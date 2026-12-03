// Mô phỏng mạch ESP32: đọc giọng nói thật (Google TTS) -> đẩy realtime từng khung 60ms -> đo độ trễ Live
import { loadConfig } from './src/config.js';
import { synthesizeSentenceToMp3 } from './src/tts.js';
import { decodeMp3ToInt16Mono24k, createOpusEncoder24k, INPUT_FRAME_SAMPLES } from './src/audio.js';
import { LiveVoice, buildLivePrompt, DEFAULT_LIVE_MODELS } from './src/live_voice.js';
import { takePendingMusic } from './src/music.js';

const cfg = loadConfig();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function to16k(pcm24) {
  const n = Math.floor((pcm24.length * 2) / 3);
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const pos = (i * 3) / 2;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const v = (pcm24[i0] || 0) * (1 - f) + (pcm24[i0 + 1] || 0) * f;
    out.writeInt16LE(Math.round(v), i * 2);
  }
  return out;
}

async function runCase(sentence) {
  const mp3 = await synthesizeSentenceToMp3(sentence);
  const pcm16k = to16k(await decodeMp3ToInt16Mono24k(mp3));
  const frameBytes = INPUT_FRAME_SAMPLES * 2;

  let t = {};
  let frames = 0;
  let out = '';
  const done = new Promise((resolve) => {
    t.resolve = resolve;
  });
  const live = new LiveVoice({
    apiKey: cfg.geminiApiKey,
    models: DEFAULT_LIVE_MODELS,
    systemPrompt: buildLivePrompt(cfg),
    esp32Bridge: null,
    opusEncoder: createOpusEncoder24k(),
    cfg,
    handlers: {
      onTurnStart: ({ userText }) => {
        t.first = Date.now();
        t.heard = userText;
      },
      onFrames: (f) => (frames += f.length),
      onTurnComplete: async ({ tailFrames, text, userText }) => {
        frames += tailFrames.length;
        out = text;
        t.heard = t.heard || userText;
        t.resolve();
      },
      onToolActivity: (e) => e.phase === 'start' && console.log('   🔧 gọi công cụ:', e.tool, JSON.stringify(e.args)),
      onClose: (c, r) => console.log('   (đóng', c, r, ')')
    }
  });
  const c0 = Date.now();
  const model = await live.connect();
  console.log(`\n▶ "${sentence}"  [model ${model}, kết nối ${Date.now() - c0}ms]`);

  // Đẩy giọng nói đúng nhịp thật 60ms/khung, sau đó im lặng (nền yên tĩnh) cho tới khi AI trả lời
  const start = Date.now();
  let i = 0;
  const total = Math.floor(pcm16k.length / frameBytes);
  const silence = Buffer.alloc(frameBytes, 0);
  let endSpeechAt = 0;
  while (!t.first && Date.now() - start < 25000) {
    const buf = i < total ? pcm16k.subarray(i * frameBytes, (i + 1) * frameBytes) : silence;
    live.sendAudio(Buffer.from(buf));
    i++;
    if (i === total) endSpeechAt = Date.now();
    await sleep(Math.max(0, start + i * 60 - Date.now()));
  }
  const reaction = t.first ? t.first - endSpeechAt : null;
  await Promise.race([done, sleep(20000)]);
  console.log(`   ⏱ Từ lúc bạn NÓI XONG đến lúc AI bắt đầu nói: ${reaction}ms`);
  console.log(`   👂 AI nghe được: "${t.heard}"`);
  console.log(`   💬 AI trả lời: "${out}" (${frames} khung Opus = ${(frames * 0.06).toFixed(1)}s)`);
  live.close();
  return reaction;
}

for (const q of process.argv.slice(2)) await runCase(q);
process.exit(0);
