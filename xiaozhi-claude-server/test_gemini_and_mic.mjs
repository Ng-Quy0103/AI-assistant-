import assert from 'assert';
import { SpeechSegmenter, INPUT_FRAME_SAMPLES } from './src/audio.js';
import { normalizeMicPcm16 } from './src/stt.js';
import { streamClaudeWithMcp } from './src/claude_agent.js';

async function testAll() {
  console.log('1️⃣ Kiểm thử Mic INMP441 tiếng nhỏ (RMS ~110, trước đây bị ngưỡng 420 chặn)...');
  const seg = new SpeechSegmenter({ rmsThreshold: 55, silenceMs: 360, minSpeechMs: 180 });
  const quietVoice = Buffer.alloc(INPUT_FRAME_SAMPLES * 2);
  for (let i = 0; i < INPUT_FRAME_SAMPLES; i++) {
    // Biên độ đỉnh chỉ 160 (RMS ~113 - giống nói nhỏ cách mạch INMP441 60cm!)
    quietVoice.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / 16000) * 160), i * 2);
  }
  const silence = Buffer.alloc(INPUT_FRAME_SAMPLES * 2, 0);

  let outPcm = null;
  for (let i = 0; i < 6; i++) seg.pushPcmFrame(quietVoice);
  assert(seg.speaking === true, 'VAD nhạy cao phải bắt được giọng nói nhỏ của INMP441!');
  for (let i = 0; i < 8; i++) outPcm = seg.pushPcmFrame(silence) || outPcm;
  assert(outPcm && outPcm.length > 0, 'Phải tự động chốt câu khi ngừng nói!');

  const boosted = normalizeMicPcm16(outPcm);
  let maxAfter = 0;
  for (let i = 0; i < boosted.length / 2; i++) {
    maxAfter = Math.max(maxAfter, Math.abs(boosted.readInt16LE(i * 2)));
  }
  assert(maxAfter > 2000, `Khuếch đại tự động phải nâng biên độ từ 160 lên >2000 (thực tế: ${maxAfter})`);
  console.log(`   ✅ Đã bắt gọn tiếng nói nhỏ (RMS ~113) và tự khuếch đại biên độ đỉnh 160 -> ${maxAfter}!`);

  console.log('2️⃣ Kiểm thử khóa Gemini Pro mới (AQ.Ab8RN6...) gọi MCP điều khiển phần cứng ESP32...');
  let setVol = null;
  const mockEsp32 = {
    getExecutableTools: () => [
      {
        claudeName: 'esp32__self_audio_speaker_set_volume',
        originalName: 'self.audio_speaker.set_volume',
        description: 'Set speaker volume (0-100) on ESP32',
        input_schema: {
          type: 'object',
          properties: { volume: { type: 'integer', description: 'Volume 0-100' } },
          required: ['volume']
        },
        execute: async ({ volume }) => {
          setVol = volume;
          return 'true';
        }
      }
    ]
  };

  const { replyText, providerLabel } = await streamClaudeWithMcp({
    userText: 'Chỉnh âm lượng loa ESP32 lên mức 85 giúp mình nhé!',
    conversationHistory: [],
    esp32Bridge: mockEsp32
  });

  console.log('   💎 Engine:', providerLabel);
  console.log('   🔊 Âm lượng MCP đã chỉnh:', setVol);
  console.log('   💬 Gemini trả lời:', replyText);
  assert(setVol === 85, 'Gemini phải gọi thành công MCP self.audio_speaker.set_volume(85)!');
  console.log('\n🎉 KIỂM THỬ MICRO NHẠY CAO + GEMINI PRO MCP THÀNH CÔNG 100%!');
}

testAll().catch((e) => {
  console.error('❌ Lỗi:', e);
  process.exit(1);
});
