import assert from 'assert';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import {
  createOpusDecoder16k,
  createOpusEncoder24k,
  encodeInt16Mono24kToOpusFrames,
  SpeechSegmenter,
  buildWavBuffer
} from './src/audio.js';
import { StreamingSentenceSplitter } from './src/claude_agent.js';
import { getBuiltinToolsDefinitions } from './src/mcp_hub.js';

const TEST_PORT = 18088;

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runTests() {
  console.log('1️⃣ Kiểm thử WASM Opus 16kHz/24kHz, VAD & WAV...');
  const enc24 = createOpusEncoder24k();
  const sine24k = new Int16Array(24000); // 1 giây âm thanh 440Hz
  for (let i = 0; i < sine24k.length; i++) {
    sine24k[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 12000);
  }
  const opusFrames = encodeInt16Mono24kToOpusFrames(sine24k, enc24);
  assert(opusFrames.length >= 17, 'Số khung Opus 60ms phải >= 17');

  const dec16 = createOpusDecoder16k();
  const seg = new SpeechSegmenter({ rmsThreshold: 300, silenceMs: 300, minSpeechMs: 180 });
  const voiceFrame16k = Buffer.alloc(960 * 2);
  for (let i = 0; i < 960; i++) {
    voiceFrame16k.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * i) / 16000) * 8000), i * 2);
  }
  const encodedVoice = dec16.encode(voiceFrame16k, 960);
  const decodedVoice = dec16.decode(encodedVoice);
  assert(decodedVoice.length === 960 * 2, 'Giải mã Opus 16kHz 60ms phải đúng 1920 bytes');

  let segmented = null;
  for (let i = 0; i < 6; i++) segmented = seg.pushPcmFrame(voiceFrame16k);
  assert(segmented === null, 'Đang nói chưa được ngắt câu');
  const silenceFrame16k = Buffer.alloc(960 * 2, 0);
  for (let i = 0; i < 6; i++) {
    segmented = seg.pushPcmFrame(silenceFrame16k) || segmented;
  }
  assert(segmented && segmented.length > 0, 'VAD phải tự động chốt câu sau khoảng lặng');
  const wav = buildWavBuffer(segmented);
  assert(wav.subarray(0, 4).toString() === 'RIFF', 'Header WAV hợp lệ');
  console.log('   ✅ Opus WASM, VAD và WAV hoạt động chuẩn xác!');

  console.log('2️⃣ Kiểm thử bộ tách câu & cảm xúc Claude (StreamingSentenceSplitter)...');
  let capturedEmotion = null;
  const sentences = [];
  const splitter = new StreamingSentenceSplitter({
    onEmotion: (em) => { capturedEmotion = em; },
    onSentence: (s) => { sentences.push(s); }
  });
  splitter.push('[winking] Chào bạn, phiên bản v2.0.2 đang chạy mượt mà. ');
  splitter.push('Hôm nay nhiệt độ là 28.5 độ C! Bạn cần giúp gì không?');
  splitter.flush();
  assert.strictEqual(capturedEmotion, 'winking');
  assert.strictEqual(sentences.length, 3);
  assert(sentences[0].includes('v2.0.2'), 'Không được cắt nhầm dấu chấm trong v2.0.2');
  assert(sentences[1].includes('28.5'), 'Không được cắt nhầm số thập phân 28.5');
  console.log('   ✅ Tách cảm xúc & tách câu streaming hoạt động chuẩn xác!');

  console.log('3️⃣ Kiểm thử công cụ MCP thông minh tích hợp sẵn...');
  const builtins = getBuiltinToolsDefinitions();
  const timeTool = builtins.find((t) => t.originalName === 'get_current_datetime');
  const timeRes = JSON.parse(await timeTool.execute({ timezone: 'Asia/Ho_Chi_Minh' }));
  assert(timeRes.formatted && timeRes.unixMs > 0);
  console.log('   ✅ Built-in MCP Tools hoạt động chuẩn xác:', timeRes.formatted);

  console.log('4️⃣ Khởi động Server thật và giả lập mạch ESP32-S3 kết nối OTA + WebSocket + MCP...');
  const proc = spawn(process.execPath, ['src/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(TEST_PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    let booted = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
        if (r.ok) { booted = true; break; }
      } catch {}
      await sleep(200);
    }
    assert(booted, 'Server phải khởi động thành công');

    // Test giao diện Web HTML
    const htmlRes = await fetch(`http://127.0.0.1:${TEST_PORT}/`);
    const htmlText = await htmlRes.text();
    assert(htmlText.includes('XiaoZhi ESP32 — AI + MCP Server'), 'Trang Web Quản trị phải tải thành công');

    // Test ESP32 gọi POST /xiaozhi/ota/
    const otaRes = await fetch(`http://127.0.0.1:${TEST_PORT}/xiaozhi/ota/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Device-Id': 'aa:bb:cc:11:22:33',
        'Client-Id': 'esp32-s3-test-uuid',
        'User-Agent': 'bread-compact-wifi-lcd/2.0.2'
      },
      body: JSON.stringify({
        application: { version: '2.0.2' },
        board: { type: 'bread-compact-wifi-lcd', name: 'bread-compact-wifi-lcd' }
      })
    });
    const otaData = await otaRes.json();
    assert(otaData.websocket?.url?.includes(`/xiaozhi/v1/`), 'OTA phải trả về đường dẫn WebSocket /xiaozhi/v1/');
    assert(!otaData.activation, 'OTA không được khóa mã kích hoạt 6 số');
    console.log('   ✅ OTA Handshake thành công:', otaData.websocket.url);

    // Test ESP32 mở WebSocket & đồng bộ MCP phần cứng (initialize -> tools/list -> tools/call)
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/xiaozhi/v1/`, {
        headers: {
          'Device-Id': 'aa:bb:cc:11:22:33',
          'Client-Id': 'esp32-s3-test-uuid',
          'Protocol-Version': '1'
        }
      });

      let helloReceived = false;
      let sessionId = '';
      let volumeSetValue = null;

      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'hello',
          version: 1,
          features: { mcp: true },
          transport: 'websocket',
          audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 }
        }));
      });

      ws.on('message', async (raw, isBinary) => {
        if (isBinary) return;
        const msg = JSON.parse(raw.toString());

        if (msg.type === 'hello') {
          helloReceived = true;
          sessionId = msg.session_id;
          assert.strictEqual(msg.transport, 'websocket');
          assert.strictEqual(msg.audio_params.sample_rate, 24000);
        } else if (msg.type === 'mcp') {
          const p = msg.payload;
          assert.strictEqual(typeof p.id, 'number', 'JSON-RPC id gửi xuống ESP32 bắt buộc là số nguyên!');

          if (p.method === 'initialize') {
            ws.send(JSON.stringify({
              session_id: sessionId,
              type: 'mcp',
              payload: {
                jsonrpc: '2.0',
                id: p.id,
                result: {
                  protocolVersion: '2024-11-05',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'bread-compact-wifi-lcd', version: '2.0.2' }
                }
              }
            }));
          } else if (p.method === 'tools/list') {
            ws.send(JSON.stringify({
              session_id: sessionId,
              type: 'mcp',
              payload: {
                jsonrpc: '2.0',
                id: p.id,
                result: {
                  tools: [
                    {
                      name: 'self.get_device_status',
                      description: 'Get device status',
                      inputSchema: { type: 'object', properties: {} }
                    },
                    {
                      name: 'self.audio_speaker.set_volume',
                      description: 'Set speaker volume',
                      inputSchema: {
                        type: 'object',
                        properties: { volume: { type: 'integer', minimum: 0, maximum: 100 } },
                        required: ['volume']
                      }
                    }
                  ]
                }
              }
            }));

            // Đợi server lưu danh sách tool rồi gọi thử tools/call từ REST API xuống ESP32!
            setTimeout(async () => {
              try {
                const stRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/status`);
                const stJson = await stRes.json();
                assert.strictEqual(stJson.activeSessions.length, 1);
                assert.strictEqual(stJson.activeSessions[0].mcpTools.length, 2);

                const callRes = await fetch(`http://127.0.0.1:${TEST_PORT}/api/device/${sessionId}/call-tool`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    name: 'self.audio_speaker.set_volume',
                    arguments: { volume: 88 }
                  })
                });
                const callJson = await callRes.json();
                assert(callJson.success, 'Gọi MCP tools/call xuống ESP32 phải thành công');
                assert.strictEqual(volumeSetValue, 88);
                ws.close();
                resolve();
              } catch (e) {
                reject(e);
              }
            }, 150);
          } else if (p.method === 'tools/call') {
            if (p.params.name === 'self.audio_speaker.set_volume') {
              volumeSetValue = p.params.arguments.volume;
            }
            ws.send(JSON.stringify({
              session_id: sessionId,
              type: 'mcp',
              payload: {
                jsonrpc: '2.0',
                id: p.id,
                result: {
                  content: [{ type: 'text', text: 'true' }],
                  isError: false
                }
              }
            }));
          }
        }
      });

      ws.on('error', reject);
    });

    console.log('   ✅ WebSocket Hello + Đồng bộ danh sách MCP + Gọi điều khiển phần cứng ESP32 thành công 100%!');
  } finally {
    proc.kill();
  }

  console.log('\n🎉 TẤT CẢ BÀI KIỂM THỬ E2E ĐỀU VƯỢT QUA XUẤT SẮC!');
}

runTests().catch((err) => {
  console.error('❌ Kiểm thử thất bại:', err);
  process.exit(1);
});
