import fs from 'fs';
import path from 'path';
import { loadConfig, MODELS_DIR, DATA_DIR } from './config.js';
import { geminiModelOrder, markGeminiModelBad, geminiGenerationExtras, timeoutSignal } from './gemini_models.js';
import { buildWavBuffer, computePcmRms, INPUT_SAMPLE_RATE } from './audio.js';

let localWhisperPipeline = null;
let localWhisperLoadingPromise = null;

const LANG_TO_ISO = {
  'vi-VN': 'vi',
  'en-US': 'en',
  'zh-CN': 'zh',
  'ja-JP': 'ja',
  'ko-KR': 'ko'
};

const LANG_TO_WHISPER_NAME = {
  'vi-VN': 'vietnamese',
  'en-US': 'english',
  'zh-CN': 'chinese',
  'ja-JP': 'japanese',
  'ko-KR': 'korean'
};

/**
 * Tự động chuẩn hóa/khuếch đại biên độ PCM 16-bit của micro INMP441 trước khi nhận diện giọng nói
 * Giúp nói nhỏ hoặc đứng xa 1-2 mét vẫn nghe cực rõ!
 */
export function normalizeMicPcm16(pcmBuffer) {
  const samples = pcmBuffer.length >> 1;
  if (samples === 0) return pcmBuffer;

  let peak = 0;
  for (let i = 0; i < samples; i++) {
    const abs = Math.abs(pcmBuffer.readInt16LE(i * 2));
    if (abs > peak) peak = abs;
  }

  // Nếu hoàn toàn im lặng (peak < 15) thì giữ nguyên
  if (peak < 15) return pcmBuffer;

  // Đưa đỉnh âm thanh về khoảng ~22000 (67% full-scale), tối đa khuếch đại 18 lần cho micro INMP441 nhỏ tiếng
  const gain = Math.min(18.0, Math.max(1.0, 22000 / peak));
  if (gain <= 1.15) return pcmBuffer;

  const out = Buffer.allocUnsafe(pcmBuffer.length);
  for (let i = 0; i < samples; i++) {
    const boosted = Math.round(pcmBuffer.readInt16LE(i * 2) * gain);
    const clamped = boosted > 32767 ? 32767 : boosted < -32768 ? -32768 : boosted;
    out.writeInt16LE(clamped, i * 2);
  }
  return out;
}

function pcm16BufferToFloat32(pcmBuffer) {
  const samples = pcmBuffer.length >> 1;
  const float32 = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    float32[i] = pcmBuffer.readInt16LE(i * 2) / 32768.0;
  }
  return float32;
}

/**
 * Nhận diện giọng nói tiếng Việt siêu chuẩn bằng Google Gemini Multimodal Audio API
 */
async function transcribeWithGeminiAudio(pcmBuffer, cfg) {
  const key = (cfg.geminiApiKey || '').trim();
  if (!key) throw new Error('Chưa có Gemini API Key');

  const wavBuffer = buildWavBuffer(pcmBuffer, INPUT_SAMPLE_RATE, 1);
  const base64Wav = wavBuffer.toString('base64');

  const candidateModels = geminiModelOrder(cfg.geminiModel);

  let lastErr = null;
  for (const model of candidateModels) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          generationConfig: {
            temperature: 0,
            ...geminiGenerationExtras(model)
          },
          contents: [
            {
              role: 'user',
              parts: [
                { inlineData: { mimeType: 'audio/wav', data: base64Wav } },
                {
                  text: 'Đây là câu nói ngắn của người dùng Việt Nam gửi cho trợ lý giọng nói tên Tiểu Trí (hỏi đáp, phát nhạc, điều khiển loa/âm lượng/đèn/màn hình). Từ/tên có thể gặp: Sơn Tùng M-TP, Mỹ Tâm, Đen Vâu, Hà Anh Tuấn, phát nhạc, bật nhạc, tăng/giảm âm lượng, độ sáng, Tiểu Trí. Hãy chép lại CHÍNH XÁC từng từ câu nói của người dùng trong đoạn ghi âm này (ưu tiên tiếng Việt). Chỉ trả về đúng nội dung lời nói, tuyệt đối không giải thích, không thêm dấu ngoặc kép. Nếu đoạn ghi âm chỉ toàn tiếng ồn/im lặng không có tiếng người nói, hãy trả về đúng từ: SILENCE'
                }
              ]
            }
          ]
        }),
        signal: timeoutSignal(10000)
      });

      if (!res.ok) {
        markGeminiModelBad(model, res.status);
        lastErr = new Error(`Gemini STT (${model}) HTTP ${res.status}`);
        continue;
      }

      const data = await res.json();
      const rawText = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join(' ')
        .trim();

      if (!rawText || /^silence$/i.test(rawText)) {
        return '';
      }
      return rawText.replace(/^["']|["']$/g, '').trim();
    } catch (err) {
      markGeminiModelBad(model, 503);
      lastErr = err;
    }
  }

  throw lastErr || new Error('Không thể nhận diện giọng nói qua Gemini');
}

async function transcribeWithGroq(pcmBuffer, cfg) {
  const wavBuffer = buildWavBuffer(pcmBuffer, INPUT_SAMPLE_RATE, 1);
  const isoLang = LANG_TO_ISO[cfg.sttLanguage] || 'vi';

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', cfg.groqSttModel || 'whisper-large-v3-turbo');
  form.append('language', isoLang);
  form.append('response_format', 'json');
  form.append('temperature', '0');

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${cfg.groqApiKey.trim()}` },
    body: form
  });

  if (!res.ok) {
    throw new Error(`Groq STT lỗi (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  return (data.text || '').trim();
}

async function transcribeWithOpenAI(pcmBuffer, cfg) {
  const apiKey = (cfg.openaiSttApiKey || cfg.openaiCompatibleApiKey || '').trim();
  if (!apiKey) throw new Error('Chưa cấu hình OpenAI STT API Key');
  const baseUrl = (cfg.openaiSttBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const wavBuffer = buildWavBuffer(pcmBuffer, INPUT_SAMPLE_RATE, 1);
  const isoLang = LANG_TO_ISO[cfg.sttLanguage] || 'vi';

  const form = new FormData();
  form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', cfg.openaiSttModel || 'whisper-1');
  form.append('language', isoLang);
  form.append('response_format', 'json');

  const res = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form
  });

  if (!res.ok) {
    throw new Error(`OpenAI STT lỗi (${res.status}): ${await res.text()}`);
  }
  const data = await res.json();
  return (data.text || '').trim();
}

export async function getLocalWhisperPipeline() {
  if (localWhisperPipeline) return localWhisperPipeline;
  if (localWhisperLoadingPromise) return localWhisperLoadingPromise;

  localWhisperLoadingPromise = (async () => {
    console.log('[STT] Đang khởi tạo mô hình nhận diện giọng nói Local Whisper...');
    const { pipeline, env } = await import('@huggingface/transformers');
    env.cacheDir = MODELS_DIR;
    localWhisperPipeline = await pipeline(
      'automatic-speech-recognition',
      'onnx-community/whisper-base',
      { dtype: 'q8' }
    );
    console.log('[STT] Mô hình Local Whisper (whisper-base q8) đã sẵn sàng!');
    return localWhisperPipeline;
  })();

  try {
    return await localWhisperLoadingPromise;
  } catch (err) {
    localWhisperLoadingPromise = null;
    throw err;
  }
}

async function transcribeWithLocalWhisper(pcmBuffer, cfg) {
  const transcriber = await getLocalWhisperPipeline();
  const float32Audio = pcm16BufferToFloat32(pcmBuffer);
  const langName = LANG_TO_WHISPER_NAME[cfg.sttLanguage] || 'vietnamese';

  const result = await transcriber(float32Audio, {
    language: langName,
    task: 'transcribe'
  });

  return (result?.text || '').trim();
}

/**
 * Hàm chính chuyển đổi PCM 16kHz s16le từ micro ESP32 thành văn bản
 */
export async function transcribePcm16k(rawPcmBuffer) {
  const cfg = loadConfig();
  const provider = cfg.sttProvider || 'auto';
  const rawRms = Math.round(computePcmRms(rawPcmBuffer));
  // Chẩn đoán mic: lưu bản thu gốc + thống kê để biết mic có bị rè/méo/clip không
  try {
    const n = rawPcmBuffer.length >> 1;
    let peak = 0, clip = 0, sum = 0;
    const frameRms = [];
    const FR = 960;
    for (let f = 0; f + FR <= n; f += FR) {
      let e = 0;
      for (let i = f; i < f + FR; i++) {
        const v = rawPcmBuffer.readInt16LE(i * 2);
        const a = Math.abs(v);
        if (a > peak) peak = a;
        if (a >= 32000) clip++;
        sum += v;
        e += v * v;
      }
      frameRms.push(Math.sqrt(e / FR));
    }
    frameRms.sort((a, b) => a - b);
    const q = (x) => Math.round(frameRms[Math.floor((frameRms.length - 1) * x)] || 0);
    console.log(`[MIC-DIAG] ${(n / 16000).toFixed(1)}s peak=${peak} clip=${clip} dc=${Math.round(sum / n)} frameRMS min/med/max=${q(0)}/${q(0.5)}/${q(1)}`);
    fs.writeFileSync(path.join(DATA_DIR, 'last_mic.wav'), buildWavBuffer(rawPcmBuffer, INPUT_SAMPLE_RATE, 1));
  } catch {}
  const pcmBuffer = normalizeMicPcm16(rawPcmBuffer);
  const normRms = Math.round(computePcmRms(pcmBuffer));
  console.log(`[STT] Âm lượng thu gốc RMS=${rawRms} -> Sau khuếch đại chuẩn hóa RMS=${normRms}`);

  let text = '';
  if (provider === 'groq' || (provider === 'auto' && cfg.groqApiKey && cfg.groqApiKey.trim())) {
    text = await transcribeWithGroq(pcmBuffer, cfg);
  } else if (provider === 'gemini' || (provider === 'auto' && cfg.geminiApiKey && cfg.geminiApiKey.trim())) {
    try {
      text = await transcribeWithGeminiAudio(pcmBuffer, cfg);
    } catch (err) {
      console.warn('[STT] Gemini Audio bận, chuyển sang Local Whisper dự phòng:', err.message);
      text = await transcribeWithLocalWhisper(pcmBuffer, cfg);
    }
  } else if (provider === 'openai' || (provider === 'auto' && cfg.openaiSttApiKey && cfg.openaiSttApiKey.trim())) {
    text = await transcribeWithOpenAI(pcmBuffer, cfg);
  } else {
    text = await transcribeWithLocalWhisper(pcmBuffer, cfg);
  }

  const junkPatterns = [
    /^subtitles by/i,
    /^hãy subscribe/i,
    /^cảm ơn các bạn đã theo dõi/i,
    /^ghiền mì gõ/i,
    /^la la school/i,
    /^silence$/i,
    /^\.+$/,
    /^[\s,?!.-]+$/
  ];
  for (const pat of junkPatterns) {
    if (pat.test(text)) return '';
  }

  return text;
}
