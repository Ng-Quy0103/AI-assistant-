// Mạch ESP32 giả: hello -> listen start -> gửi giọng nói thật dạng Opus 16kHz -> kiểm tra phản hồi real-time
import { EventEmitter } from 'events';
import OpusScript from 'opusscript';
import { loadConfig } from './src/config.js';
import { synthesizeSentenceToMp3 } from './src/tts.js';
import { decodeMp3ToInt16Mono24k, INPUT_FRAME_SAMPLES } from './src/audio.js';
import { XiaozhiDeviceSession } from './src/xiaozhi_session.js';

const cfg = loadConfig();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function to16k(pcm24) {
  const n = Math.floor((pcm24.length * 2) / 3);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const pos = (i * 3) / 2;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    out[i] = Math.round((pcm24[i0] || 0) * (1 - f) + (pcm24[i0 + 1] || 0) * f);
  }
  return out;
}

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.json = [];
    this.audioOut = 0;
    this.firstAudioAt = 0;
  }
  send(data, opts) {
    if (opts?.binary) {
      this.audioOut++;
      if (!this.firstAudioAt) this.firstAudioAt = Date.now();
    } else {
      const m = JSON.parse(data);
      this.json.push({ t: Date.now(), m });
      if (m.type === 'mcp') {
        // Giả lập mạch trả lời MCP: initialize + tools/list + tools/call
        const p = m.payload;
        if (p.method === 'initialize') this.reply(p.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'esp32', version: '1' } });
        else if (p.method === 'tools/list')
          this.reply(p.id, {
            tools: [
              {
                name: 'self.audio_speaker.set_volume',
                description: 'Set speaker volume 0-100',
                inputSchema: { type: 'object', properties: { volume: { type: 'integer' } }, required: ['volume'] }
              }
            ]
          });
        else if (p.method === 'tools/call') {
          this.volumeSet = p.params?.arguments?.volume;
          this.reply(p.id, { content: [{ type: 'text', text: 'true' }], isError: false });
        }
      }
    }
  }
  reply(id, result) {
    setTimeout(() => this.emit('message', Buffer.from(JSON.stringify({ type: 'mcp', payload: { jsonrpc: '2.0', id, result } })), false), 5);
  }
  close() {
    this.readyState = 3;
  }
}

async function main() {
  const ws = new FakeWs();
  const bus = new EventEmitter();
  const session = new XiaozhiDeviceSession(ws, { headers: { 'device-id': 'test-esp32' }, socket: { remoteAddress: '127.0.0.1' } }, bus);

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'hello', version: 1, features: { mcp: true } })), false);
  await sleep(2500); // chờ khám phá công cụ + kết nối Live sớm
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' })), false);
  await sleep(200);

  const sentence = process.argv[2] || 'Đặt âm lượng loa lên bảy mươi giúp tôi';
  const mp3 = await synthesizeSentenceToMp3(sentence);
  const pcm = to16k(await decodeMp3ToInt16Mono24k(mp3));
  const enc = new OpusScript(16000, 1, OpusScript.Application.VOIP);

  const start = Date.now();
  const total = Math.floor(pcm.length / INPUT_FRAME_SAMPLES);
  let endAt = 0;
  for (let i = 0; i < 400 && !ws.firstAudioAt; i++) {
    let frame;
    if (i < total) frame = pcm.subarray(i * INPUT_FRAME_SAMPLES, (i + 1) * INPUT_FRAME_SAMPLES);
    else frame = new Int16Array(INPUT_FRAME_SAMPLES);
    const opus = Buffer.from(enc.encode(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength), INPUT_FRAME_SAMPLES));
    ws.emit('message', opus, true);
    if (i === total - 1) endAt = Date.now();
    await sleep(Math.max(0, start + (i + 1) * 60 - Date.now()));
  }
  await sleep(9000); // cho AI nói hết

  const types = ws.json.map((j) => `${j.m.type}${j.m.state ? ':' + j.m.state : ''}`).filter((x) => x !== 'mcp');
  console.log('\n--- KẾT QUẢ ---');
  console.log('Lệnh gửi xuống mạch:', types.join(' > '));
  console.log('Gói âm thanh Opus gửi xuống mạch:', ws.audioOut, `(~${(ws.audioOut * 0.06).toFixed(1)}s)`);
  console.log('⏱ Từ lúc nói xong đến khi mạch nhận tiếng đầu tiên:', ws.firstAudioAt ? ws.firstAudioAt - endAt + 'ms' : 'KHÔNG CÓ ÂM THANH');
  console.log('Âm lượng mạch được chỉnh:', ws.volumeSet ?? '(không gọi)');
  session.live?.close();
  process.exit(ws.audioOut > 0 ? 0 : 1);
}
main();
