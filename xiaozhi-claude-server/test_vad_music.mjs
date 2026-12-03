import assert from 'assert';
import fs from 'fs';
import { SpeechSegmenter, INPUT_FRAME_SAMPLES, decodeMp3ToInt16Mono24k, encodeInt16Mono24kToOpusFrames, createOpusEncoder24k } from './src/audio.js';
import { findTrack, fetchPreviewMp3, takePendingMusic } from './src/music.js';
import { streamClaudeWithMcp } from './src/claude_agent.js';

function frame(amp, freq = 300, noise = 0) {
  const b = Buffer.alloc(INPUT_FRAME_SAMPLES * 2);
  for (let i = 0; i < INPUT_FRAME_SAMPLES; i++) {
    const v = Math.sin((2 * Math.PI * freq * i) / 16000) * amp + (Math.random() - 0.5) * 2 * noise;
    b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), i * 2);
  }
  return b;
}

function runScenario(name, noiseAmp, speechAmp, leadFrames) {
  const seg = new SpeechSegmenter({ rmsThreshold: 55, silenceMs: 600, minSpeechMs: 180 });
  let out = null;
  let frames = 0;
  const feed = (f) => { frames++; const r = seg.pushPcmFrame(f); if (r && !out) out = r; };
  for (let i = 0; i < leadFrames; i++) feed(frame(0, 300, noiseAmp));          // nền ồn
  for (let i = 0; i < 25; i++) feed(frame(speechAmp, 300 + (i % 5) * 40, noiseAmp)); // ~1.5s nói
  for (let i = 0; i < 40; i++) feed(frame(0, 300, noiseAmp));                  // im lặng + ồn nền
  const secs = out ? (out.length / 32000).toFixed(1) : 'KHÔNG CẮT ĐƯỢC';
  console.log(`   ${name}: câu thu được ${secs}s (đã đẩy ${(frames * 0.06).toFixed(1)}s âm thanh vào)`);
  assert(out, name + ': phải tự cắt câu');
  assert(out.length / 32000 < 5, name + ': câu thu quá dài, VAD chưa cắt đúng');
}

console.log('1) Bộ cắt câu (VAD)');
runScenario('Phòng yên tĩnh (nền ~10)', 15, 3000, 8);
runScenario('Phòng ồn vừa (nền ~800, như log thật)', 1400, 4500, 8);
runScenario('Nói ngay lúc bấm nút (không có đoạn nền)', 600, 4000, 0);
runScenario('Nói nhỏ (160) phòng yên', 4, 160, 8);

console.log('2) Nhạc Sơn Tùng M-TP');
const t = await findTrack('Sơn Tùng MTP');
console.log(`   Tìm thấy: ${t.title} - ${t.artist}`);
const mp3 = await fetchPreviewMp3(t.previewUrl);
const pcm = await decodeMp3ToInt16Mono24k(mp3);
const frames = encodeInt16Mono24kToOpusFrames(pcm, createOpusEncoder24k());
console.log(`   Giải mã ${mp3.length} byte MP3 -> ${frames.length} khung Opus (~${(frames.length * 0.06).toFixed(0)}s)`);
assert(frames.length > 300, 'Phải có >= 18s nhạc');

console.log('3) Gemini hiểu "phát nhạc Sơn Tùng MTP" và gọi công cụ phát nhạc');
const s = Date.now();
const r = await streamClaudeWithMcp({ userText: 'phát nhạc Sơn Tùng MTP', conversationHistory: [] });
console.log(`   ${Date.now() - s}ms | ${r.replyText}`);
const pending = takePendingMusic();
assert(pending, 'AI phải gọi builtin__play_music');
console.log(`   Sẽ phát: ${pending.title} - ${pending.artist}`);
console.log('\nTẤT CẢ ĐỀU ĐẠT');
