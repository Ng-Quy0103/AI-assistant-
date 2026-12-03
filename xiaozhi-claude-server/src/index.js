import http from 'http';
import dgram from 'dgram';
import path from 'path';
import { EventEmitter } from 'events';
import express from 'express';
import multer from 'multer';
import { WebSocketServer } from 'ws';

import {
  ROOT_DIR,
  loadConfig,
  saveConfig,
  getLanIp,
  loadMcpServersConfig,
  saveMcpServersConfig,
  loadMemories,
  saveMemories
} from './config.js';
import {
  externalMcpManager,
  getBuiltinToolsDefinitions
} from './mcp_hub.js';
import { streamClaudeWithMcp, explainImageWithClaude, resolveProviderAndKey } from './claude_agent.js';
import { synthesizeSentenceToMp3 } from './tts.js';
import { XiaozhiDeviceSession } from './xiaozhi_session.js';

const app = express();
const upload = multer({ storage: multer.memoryStorage() });
const eventBus = new EventEmitter();
eventBus.setMaxListeners(100);

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(ROOT_DIR, 'public')));

// Danh sách phiên WebSocket ESP32 đang hoạt động & lịch sử thiết bị đã điểm danh OTA
const activeSessions = new Map(); // sessionId -> XiaozhiDeviceSession
const knownDevices = new Map();   // deviceId -> metadata
const recentLogs = [];
let webChatHistory = [];

function pushLog(entry) {
  recentLogs.push(entry);
  if (recentLogs.length > 150) recentLogs.shift();
}

eventBus.on('log', (entry) => pushLog(entry));

// ============================================================================
// 1. ENDPOINT OTA & CẤP PHÁT CẤU HÌNH WEBSOCKET CHO ESP32 (ota.cc)
// ============================================================================
function handleXiaozhiOta(req, res) {
  const cfg = loadConfig();
  const deviceId = req.headers['device-id'] || 'unknown-device';
  const clientId = req.headers['client-id'] || 'unknown-client';
  const userAgent = req.headers['user-agent'] || '';

  let bodyObj = {};
  if (req.body && typeof req.body === 'object') {
    bodyObj = req.body;
  }

  const currentFwVersion = bodyObj?.application?.version || '2.0.2';
  const boardName = bodyObj?.board?.name || bodyObj?.board?.type || userAgent || 'ESP32-S3';

  // Ưu tiên lấy đúng IP mà ESP32 vừa gọi tới trong header Host
  let hostForDevice = getLanIp();
  if (!cfg.publicHost && req.headers.host) {
    const reqHostOnly = req.headers.host.split(':')[0];
    if (reqHostOnly && reqHostOnly !== 'localhost' && reqHostOnly !== '127.0.0.1') {
      hostForDevice = reqHostOnly;
    }
  }

  const wsUrl = `ws://${hostForDevice}:${cfg.port}/xiaozhi/v1/`;

  knownDevices.set(deviceId, {
    deviceId,
    clientId,
    boardName,
    firmwareVersion: currentFwVersion,
    lastOtaCheck: new Date().toISOString(),
    remoteIp: req.socket?.remoteAddress || ''
  });

  const logEntry = {
    time: new Date().toISOString(),
    deviceId,
    message: `Thiết bị điểm danh OTA (${boardName}, v${currentFwVersion}) -> Cấp WebSocket: ${wsUrl}`
  };
  console.log(`[OTA] ${logEntry.message}`);
  eventBus.emit('log', logEntry);
  eventBus.emit('device_changed');

  // Trả về JSON chuẩn xác theo main/ota.cc (Bỏ qua activation để vào thẳng chế độ sẵn sàng!)
  res.status(200).json({
    server_time: {
      timestamp: Date.now(),
      timezone_offset: 420 // UTC+7 Việt Nam
    },
    firmware: {
      version: currentFwVersion,
      url: ''
    },
    websocket: {
      url: wsUrl,
      token: 'xiaozhi-claude-mcp',
      version: 1
    }
  });
}

app.all('/xiaozhi/ota', handleXiaozhiOta);
app.all('/xiaozhi/ota/', handleXiaozhiOta);
app.all('/ota', handleXiaozhiOta);
app.all('/ota/', handleXiaozhiOta);

// ============================================================================
// 2. ENDPOINT CLAUDE VISION CHO BO MẠCH CÓ CAMERA (mcp_server.cc)
// ============================================================================
app.post('/xiaozhi/vision/explain', upload.single('file'), async (req, res) => {
  try {
    if (!req.file?.buffer) {
      return res.status(400).json({ success: false, message: 'Thiếu tệp ảnh JPEG' });
    }
    const question = req.body?.question || req.query?.question || 'Mô tả chi tiết nhưng ngắn gọn bức ảnh này bằng tiếng Việt.';
    const explanation = await explainImageWithClaude(req.file.buffer, question);
    res.json({ success: true, text: explanation });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ============================================================================
// 3. API QUẢN TRỊ CHO GIAO DIỆN WEB DASHBOARD (http://localhost:8000)
// ============================================================================
app.get('/api/status', (req, res) => {
  const cfg = loadConfig();
  const lanIp = getLanIp();
  const otaUrl = `http://${lanIp}:${cfg.port}/xiaozhi/ota/`;
  const wsUrl = `ws://${lanIp}:${cfg.port}/xiaozhi/v1/`;
  const resolved = resolveProviderAndKey(cfg);

  res.json({
    lanIp,
    port: cfg.port,
    otaUrl,
    wsUrl,
    config: cfg,
    activeAiLabel: resolved.label,
    isFreeMode: resolved.isFree,
    hasClaudeKey: Boolean(
      (cfg.anthropicApiKey && cfg.anthropicApiKey.trim()) ||
      (cfg.geminiApiKey && cfg.geminiApiKey.trim()) ||
      (cfg.openaiCompatibleApiKey && cfg.openaiCompatibleApiKey.trim())
    ),
    activeSessions: Array.from(activeSessions.values()).map((s) => s.getSummary()),
    knownDevices: Array.from(knownDevices.values()),
    builtinTools: getBuiltinToolsDefinitions().map((t) => ({
      name: t.originalName,
      claudeName: t.claudeName,
      description: t.description
    })),
    externalMcpServers: externalMcpManager.getStatusSummary(),
    memories: loadMemories(),
    recentLogs: recentLogs.slice(-50)
  });
});

app.post('/api/config', (req, res) => {
  try {
    const updated = saveConfig(req.body || {});
    res.json({ success: true, config: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/test-claude', async (req, res) => {
  const start = Date.now();
  try {
    if (req.body && Object.keys(req.body).length > 0) {
      saveConfig(req.body);
    }
    const activeEsp32 = activeSessions.values().next().value?.mcpBridge || null;
    const { replyText } = await streamClaudeWithMcp({
      userText: 'Chào bạn! Hãy giới thiệu ngắn gọn 1 câu rằng bạn là Tiểu Trí đang chạy mô hình Claude kèm MCP.',
      conversationHistory: [],
      esp32Bridge: activeEsp32
    });
    res.json({
      success: true,
      latencyMs: Date.now() - start,
      reply: replyText
    });
  } catch (err) {
    res.status(400).json({
      success: false,
      latencyMs: Date.now() - start,
      error: err.message
    });
  }
});

app.get('/api/mcp-servers', (req, res) => {
  res.json({
    config: loadMcpServersConfig(),
    status: externalMcpManager.getStatusSummary()
  });
});

app.post('/api/mcp-servers', async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body.mcpServers !== 'object') {
      return res.status(400).json({ success: false, error: 'Định dạng JSON phải có khóa "mcpServers"' });
    }
    saveMcpServersConfig(body);
    await externalMcpManager.reloadAll();
    res.json({
      success: true,
      status: externalMcpManager.getStatusSummary()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/device/:sessionId/call-tool', async (req, res) => {
  try {
    const session = activeSessions.get(req.params.sessionId);
    if (!session) {
      return res.status(404).json({ success: false, error: 'Phiên kết nối ESP32 không còn hoạt động' });
    }
    const { name, arguments: args } = req.body || {};
    const result = await session.mcpBridge.sendRpcRequest('tools/call', {
      name,
      arguments: args || {}
    });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/web-chat', async (req, res) => {
  try {
    const { message, withAudio = true, resetHistory = false } = req.body || {};
    if (resetHistory) {
      webChatHistory = [];
      if (!message) return res.json({ success: true, reply: '', historyCleared: true });
    }
    if (!message || !String(message).trim()) {
      return res.status(400).json({ success: false, error: 'Tin nhắn trống' });
    }

    // Nếu có mạch ESP32 đang kết nối, cho phép chat trên Web điều khiển luôn mạch ESP32 qua MCP!
    const activeSession = Array.from(activeSessions.values())[0] || null;
    const esp32Bridge = activeSession ? activeSession.mcpBridge : null;

    let emotion = 'happy';
    const toolCalls = [];

    const { replyText, updatedHistory } = await streamClaudeWithMcp({
      userText: String(message).trim(),
      conversationHistory: webChatHistory,
      esp32Bridge,
      onEmotion: (em) => {
        emotion = em;
      },
      onToolActivity: (evt) => {
        toolCalls.push(evt);
        eventBus.emit('mcp_activity', { deviceId: 'web-dashboard', ...evt, time: new Date().toISOString() });
      }
    });

    webChatHistory = updatedHistory;

    let audioBase64 = null;
    if (withAudio && replyText) {
      try {
        const mp3 = await synthesizeSentenceToMp3(replyText);
        if (mp3) audioBase64 = mp3.toString('base64');
      } catch (ttsErr) {
        console.warn('[WebChat TTS] Không tạo được âm thanh xem trước:', ttsErr.message);
      }
    }

    res.json({
      success: true,
      reply: replyText,
      emotion,
      toolCalls,
      audioBase64
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete('/api/memories/:id', (req, res) => {
  const memories = loadMemories();
  const filtered = req.params.id === 'all' ? [] : memories.filter((m) => m.id !== req.params.id);
  saveMemories(filtered);
  res.json({ success: true, memories: filtered });
});

// Luồng SSE đẩy log & trạng thái thời gian thực lên giao diện Web
app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const onLog = (data) => sendEvent('log', data);
  const onChat = (data) => sendEvent('chat', data);
  const onMcp = (data) => sendEvent('mcp', data);
  const onMic = (data) => sendEvent('mic', data);
  const onDevice = () =>
    sendEvent('devices', {
      activeSessions: Array.from(activeSessions.values()).map((s) => s.getSummary()),
      knownDevices: Array.from(knownDevices.values())
    });

  eventBus.on('log', onLog);
  eventBus.on('chat_message', onChat);
  eventBus.on('mcp_activity', onMcp);
  eventBus.on('mic_level', onMic);
  eventBus.on('device_changed', onDevice);

  req.on('close', () => {
    eventBus.off('log', onLog);
    eventBus.off('chat_message', onChat);
    eventBus.off('mcp_activity', onMcp);
    eventBus.off('mic_level', onMic);
    eventBus.off('device_changed', onDevice);
  });
});

// ============================================================================
// 4. KHỞI TẠO HTTP SERVER + WEBSOCKET SERVER CHUNG 1 CỔNG
// ============================================================================
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '/').split('?')[0];
  if (pathname.startsWith('/xiaozhi') || pathname === '/') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new XiaozhiDeviceSession(ws, req, eventBus);
      activeSessions.set(session.sessionId, session);
      eventBus.emit('device_changed');

      ws.on('close', () => {
        activeSessions.delete(session.sessionId);
        eventBus.emit('device_changed');
      });
    });
  } else {
    socket.destroy();
  }
});

async function bootstrap() {
  const cfg = loadConfig();
  const listenPort = Number(process.env.PORT || cfg.port || 8000);
  await externalMcpManager.reloadAll();

  server.listen(listenPort, '0.0.0.0', () => {
    // Khởi chạy cổng UDP 8001 tự động phản hồi IP mạng LAN cho mạch ESP32 (không bao giờ sợ đổi IP Wi-Fi!)
    try {
      const udpDiscovery = dgram.createSocket('udp4');
      udpDiscovery.on('message', (msg, rinfo) => {
        if (msg.toString('utf8').trim() === 'XIAOZHI_DISCOVER') {
          const currentIp = getLanIp();
          const reply = Buffer.from(`XIAOZHI_OTA=http://${currentIp}:${listenPort}/xiaozhi/ota/`);
          udpDiscovery.send(reply, rinfo.port, rinfo.address);
        }
      });
      udpDiscovery.on('error', () => {});
      udpDiscovery.bind(8001, '0.0.0.0');
    } catch {
      // ignore if port 8001 already bound in test
    }

    const lanIp = getLanIp();
    const resolved = resolveProviderAndKey(cfg);
    console.log('======================================================================');
    console.log('  🚀 XIAOZHI AI + MCP SERVER ĐÃ KHỞI ĐỘNG & SẴN SÀNG 100%!');
    console.log('======================================================================');
    console.log(`  🌐 Giao diện Quản trị & Chat thử  : http://localhost:${cfg.port}`);
    console.log(`  📡 Custom OTA URL (gắn sẵn ESP32) : http://${lanIp}:${cfg.port}/xiaozhi/ota/`);
    console.log(`  🔌 WebSocket XiaoZhi Endpoint     : ws://${lanIp}:${cfg.port}/xiaozhi/v1/`);
    console.log(`  🧠 Bộ não AI đang kích hoạt       : ${resolved.label}`);
    console.log('======================================================================');
  });
}

bootstrap().catch((err) => {
  console.error('Lỗi khởi động máy chủ:', err);
  process.exit(1);
});
