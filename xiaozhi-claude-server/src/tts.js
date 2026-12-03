import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { loadConfig } from './config.js';
import {
  createOpusEncoder24k,
  decodeMp3ToInt16Mono24k,
  encodeInt16Mono24kToOpusFrames
} from './audio.js';

/**
 * Làm sạch văn bản trước khi đưa vào bộ đọc TTS để tránh đọc ký tự Markdown
 */
export function cleanTextForTts(rawText) {
  if (!rawText) return '';
  return rawText
    .replace(/\[[a-z_]+\]/gi, '')       // Bỏ thẻ cảm xúc [happy], [thinking]...
    .replace(/```[\s\S]*?```/g, ' ')    // Bỏ khối code
    .replace(/`([^`]+)`/g, '$1')        // Bỏ dấu backtick
    .replace(/\*\*([^*]+)\*\*/g, '$1')  // Bỏ in đậm
    .replace(/\*([^*]+)\*/g, '$1')      // Bỏ in nghiêng
    .replace(/^#+\s+/gm, '')            // Bỏ tiêu đề markdown
    .replace(/https?:\/\/\S+/g, 'đường dẫn web')
    .replace(/\s+/g, ' ')
    .trim();
}

let edgeClockSynced = false;
let edgeUnavailableUntil = 0;

async function ensureEdgeClockSynced() {
  if (edgeClockSynced) return;
  try {
    const res = await fetch('https://www.microsoft.com', { method: 'HEAD' });
    const dateHdr = res.headers.get('date');
    if (dateHdr) {
      const serverMs = Date.parse(dateHdr);
      if (Number.isFinite(serverMs)) {
        MsEdgeTTS._clockOffsetMs = serverMs - Date.now();
        edgeClockSynced = true;
      }
    }
  } catch {
    // ignore
  }
}

/**
 * Tạo MP3 bằng Microsoft Edge Neural TTS (giọng Hoài My / Nam Minh siêu tự nhiên, miễn phí)
 */
async function synthesizeEdgeTtsMp3(text, cfg) {
  await ensureEdgeClockSynced();
  const tts = new MsEdgeTTS();
  try {
    const voice = cfg.edgeTtsVoice || 'vi-VN-HoaiMyNeural';
    const langMatch = /^[a-z]{2}-[A-Z]{2}/.exec(voice);
    const xmlLang = langMatch ? langMatch[0] : 'vi-VN';
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

    const rate = cfg.edgeTtsRate || '+5%';
    const pitch = cfg.edgeTtsPitch || '+0Hz';

    const safeXmlText = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    const cleanSsml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${xmlLang}'><voice name='${voice}'><prosody pitch='${pitch}' rate='${rate}' volume='+0%'>${safeXmlText}</prosody></voice></speak>`;

    const { audioStream } = tts.rawToStream(cleanSsml);
    const chunks = [];

    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Edge TTS quá thời gian chờ (12s)')), 12000);
      audioStream.on('data', (chunk) => {
        if (chunk && chunk.length > 0) chunks.push(Buffer.from(chunk));
      });
      audioStream.on('end', () => {
        clearTimeout(timeout);
        resolve();
      });
      audioStream.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    const mp3 = Buffer.concat(chunks);
    if (mp3.length === 0) {
      throw new Error('Edge TTS trả về âm thanh rỗng');
    }
    return mp3;
  } finally {
    try {
      tts.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Dự phòng Google TTS tốc độ cao (~200ms, không cần API key), hỗ trợ tự động nối câu dài > 190 ký tự
 */
async function synthesizeGoogleFallbackMp3(text, cfg) {
  const lang = (cfg.sttLanguage || 'vi-VN').split('-')[0] || 'vi';
  const words = text.split(/\s+/);
  const segments = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 185) {
      if (cur) segments.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur) segments.push(cur.trim());

  const mp3Parts = [];
  for (const seg of segments) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(lang)}&client=tw-ob&q=${encodeURIComponent(seg)}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    if (!res.ok) {
      throw new Error(`Google TTS lỗi (${res.status})`);
    }
    mp3Parts.push(Buffer.from(await res.arrayBuffer()));
  }
  return Buffer.concat(mp3Parts);
}

/**
 * Tuỳ chọn OpenAI TTS
 */
async function synthesizeOpenAiMp3(text, cfg) {
  const apiKey = (cfg.openaiSttApiKey || cfg.openaiCompatibleApiKey || '').trim();
  const baseUrl = (cfg.openaiSttBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  if (!apiKey) throw new Error('Chưa cấu hình OpenAI API Key cho TTS');

  const res = await fetch(`${baseUrl}/audio/speech`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: 'tts-1',
      voice: cfg.openaiTtsVoice || 'nova',
      input: text,
      response_format: 'mp3'
    })
  });
  if (!res.ok) {
    throw new Error(`OpenAI TTS lỗi (${res.status}): ${await res.text()}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Tổng hợp văn bản thành MP3 Buffer (dùng được cho cả trình duyệt Web lẫn giải mã sang Opus cho ESP32)
 */
export async function synthesizeSentenceToMp3(rawText) {
  const text = cleanTextForTts(rawText);
  if (!text) return null;

  const cfg = loadConfig();
  const provider = cfg.ttsProvider || 'edge';

  if (provider === 'openai') {
    return await synthesizeOpenAiMp3(text, cfg);
  }
  if (provider === 'google_tts' || Date.now() < edgeUnavailableUntil) {
    return await synthesizeGoogleFallbackMp3(text, cfg);
  }

  try {
    return await synthesizeEdgeTtsMp3(text, cfg);
  } catch (err) {
    edgeUnavailableUntil = Date.now() + 10 * 60 * 1000;
    console.warn('[TTS] Chuyển sang Google TTS tốc độ cao trong 10 phút tới:', err.message);
    return await synthesizeGoogleFallbackMp3(text, cfg);
  }
}

/**
 * Tổng hợp câu văn bản thành danh sách khung Opus 24kHz 60ms để truyền xuống ESP32
 */
export async function synthesizeSentenceToOpusFrames(rawText, opusEncoder = null) {
  const mp3 = await synthesizeSentenceToMp3(rawText);
  if (!mp3 || mp3.length === 0) return { mp3: null, frames: [] };

  const pcm16 = await decodeMp3ToInt16Mono24k(mp3);
  const encoder = opusEncoder || createOpusEncoder24k();
  const frames = encodeInt16Mono24kToOpusFrames(pcm16, encoder);
  return { mp3, frames };
}
