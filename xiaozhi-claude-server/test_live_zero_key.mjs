import assert from 'assert';
import { getLocalWhisperPipeline } from './src/stt.js';
import { streamClaudeWithMcp } from './src/claude_agent.js';
import { synthesizeSentenceToOpusFrames } from './src/tts.js';

async function main() {
  console.log('1️⃣ Đang tải sẵn mô hình Local Whisper ONNX vào data/models để người dùng nói lần đầu nhanh tức thì...');
  const pipe = await getLocalWhisperPipeline();
  const dummySilence = new Float32Array(16000);
  await pipe(dummySilence, { language: 'vietnamese', task: 'transcribe' });
  console.log('   ✅ Đã tải sẵn và khởi động ấm mô hình Local Whisper thành công!');

  console.log('2️⃣ Kiểm thử thực tế AI Miễn Phí (0 cần API Key) tự động gọi MCP phần cứng ESP32 + MCP thời gian...');
  let lampTurnedOn = false;
  const mockEsp32Bridge = {
    getExecutableTools: () => [
      {
        claudeName: 'esp32__self_lamp_turn_on',
        originalName: 'self.lamp.turn_on',
        description: '[Phần cứng ESP32 - self.lamp.turn_on] Turn on the lamp on ESP32 GPIO 18',
        input_schema: { type: 'object', properties: {} },
        execute: async () => {
          lampTurnedOn = true;
          return 'true';
        }
      }
    ]
  };

  let emotionReceived = null;
  const streamedSentences = [];
  const toolsCalled = [];

  const { replyText, providerLabel } = await streamClaudeWithMcp({
    userText: 'Hãy bật đèn trên mạch ESP32 giúp mình và cho mình biết bây giờ là mấy giờ ở Việt Nam nhé!',
    conversationHistory: [],
    esp32Bridge: mockEsp32Bridge,
    onEmotion: (em) => { emotionReceived = em; },
    onSentence: (s) => { streamedSentences.push(s); },
    onToolActivity: (evt) => {
      if (evt.phase === 'start') toolsCalled.push(evt.tool);
    }
  });

  console.log('   🧠 Engine AI:', providerLabel);
  console.log('   🔧 MCP Tools đã gọi:', toolsCalled);
  console.log('   😊 Biểu cảm LCD:', emotionReceived);
  console.log('   💬 Câu trả lời:', replyText);
  assert(lampTurnedOn, 'AI Miễn Phí phải gọi thành công công cụ bật đèn trên ESP32!');
  assert(replyText.length > 5, 'AI phải trả lời tiếng Việt hợp lệ');

  console.log('3️⃣ Kiểm thử tổng hợp giọng nói tiếng Việt Hoài My Neural -> Giải mã MP3 WASM -> Đóng gói Opus 24kHz 60ms...');
  const { mp3, frames } = await synthesizeSentenceToOpusFrames(streamedSentences[0] || replyText);
  assert(mp3 && mp3.length > 500, 'MP3 từ Edge TTS phải hợp lệ');
  assert(frames && frames.length > 5, 'Số khung Opus 24kHz 60ms phải > 5');
  console.log(`   🔊 Đã tạo thành công ${mp3.length} bytes MP3 -> ${frames.length} khung Opus 60ms sẵn sàng phát ra loa MAX98357A!`);

  console.log('\n🎉 HOÀN TẤT 100%! TOÀN BỘ HỆ THỐNG CHẠY NGAY KHÔNG CẦN NHẬP BẤT KỲ API KEY NÀO!');
}

main().catch((err) => {
  console.error('❌ Lỗi:', err);
  process.exit(1);
});
