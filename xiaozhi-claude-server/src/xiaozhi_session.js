import crypto from 'crypto';
import { EventEmitter } from 'events';
import { loadConfig } from './config.js';
import {
  createOpusDecoder16k,
  createOpusEncoder24k,
  unpackIncomingAudioPacket,
  packOutgoingAudioPacket,
  SpeechSegmenter,
  INPUT_FRAME_SAMPLES,
  FRAME_DURATION_MS
} from './audio.js';
import { transcribePcm16k } from './stt.js';
import { synthesizeSentenceToOpusFrames } from './tts.js';
import { Esp32DeviceMcpBridge } from './mcp_hub.js';
import { streamClaudeWithMcp, VALID_EMOTIONS } from './claude_agent.js';
import { takePendingMusic, fetchPreviewMp3 } from './music.js';
import { LiveVoice, buildLivePrompt, DEFAULT_LIVE_MODELS } from './live_voice.js';
import { decodeMp3ToInt16Mono24k, encodeInt16Mono24kToOpusFrames } from './audio.js';

let cachedWakeGreetingFrames = null;
const WAKE_GREETING_TEXT = 'Dạ, mình nghe đây!';

async function getWakeGreetingFrames(encoder) {
  if (cachedWakeGreetingFrames && cachedWakeGreetingFrames.length > 0) {
    return cachedWakeGreetingFrames;
  }
  try {
    const { frames } = await synthesizeSentenceToOpusFrames(WAKE_GREETING_TEXT, encoder);
    if (frames && frames.length > 0) {
      cachedWakeGreetingFrames = frames;
    }
    return frames || [];
  } catch (err) {
    console.warn('[Session] Không thể tạo sẵn âm thanh chào đánh thức:', err.message);
    return [];
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class XiaozhiDeviceSession extends EventEmitter {
  constructor(ws, req, eventBus) {
    super();
    this.ws = ws;
    this.eventBus = eventBus;
    this.sessionId = crypto.randomUUID();
    this.deviceId = req.headers['device-id'] || 'unknown-mac';
    this.clientId = req.headers['client-id'] || 'unknown-client';
    this.protocolVersion = Number(req.headers['protocol-version'] || 1) || 1;
    this.remoteIp = req.socket?.remoteAddress || '';
    this.connectedAt = new Date().toISOString();

    this.opusDecoder = createOpusDecoder16k();
    this.opusEncoder = createOpusEncoder24k();

    const cfg = loadConfig();
    this.segmenter = new SpeechSegmenter({
      rmsThreshold: cfg.vadRmsThreshold,
      silenceMs: cfg.vadSilenceMs,
      minSpeechMs: cfg.vadMinSpeechMs
    });

    this.isListening = false;
    this.listeningMode = 'auto';
    this.isSpeaking = false;
    this.isProcessingTurn = false;
    this.currentAbortController = null;
    this.conversationHistory = [];
    this.idleCloseTimer = null;
    this.inactivityFlushTimer = null;
    this.rxFrameCount = 0;
    this.rxMaxRmsWindow = 0;
    this.zeroSignalWarned = false;
    this.speechLoggedThisTurn = false;

    // Chế độ Gemini Live (real-time): âm thanh vào -> âm thanh ra
    this.live = null;
    this.liveConnecting = null; // Promise khi đang kết nối
    this.liveFailedUntil = 0;
    this.liveBuf = [];
    this.liveQueue = [];
    this.livePump = null;
    this.liveTurnActive = false;
    this.micMuteUntil = 0;
    this.liveFramesIn = 0;

    this.mcpBridge =new Esp32DeviceMcpBridge((payloadObj) => {
      this.sendJson({
        session_id: this.sessionId,
        type: 'mcp',
        payload: payloadObj
      });
    });

    this.setupSocketHandlers();
  }

  log(msg, extra = null) {
    const line = `[ESP32 ${this.deviceId}] ${msg}`;
    console.log(line, extra || '');
    this.eventBus?.emit('log', {
      time: new Date().toISOString(),
      deviceId: this.deviceId,
      sessionId: this.sessionId,
      message: msg,
      extra
    });
  }

  resetIdleTimer(timeoutMs = 35000) {
    if (this.idleCloseTimer) clearTimeout(this.idleCloseTimer);
    this.idleCloseTimer = setTimeout(() => {
      if (!this.isSpeaking && !this.isProcessingTurn && !this.segmenter.speaking) {
        this.log('Tự động đóng kênh âm thanh sau thời gian chờ rảnh để ESP32 về chế độ Standby.');
        try {
          this.ws.close();
        } catch {
          // ignore
        }
      }
    }, timeoutMs);
  }

  sendJson(obj) {
    if (this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      console.error('[WS] Lỗi gửi JSON:', err.message);
      return false;
    }
  }

  sendBinaryAudio(opusFrame, timestamp = 0) {
    if (this.ws.readyState !== 1) return false;
    try {
      const packet = packOutgoingAudioPacket(opusFrame, this.protocolVersion, timestamp);
      this.ws.send(packet, { binary: true });
      return true;
    } catch (err) {
      console.error('[WS] Lỗi gửi khung Opus:', err.message);
      return false;
    }
  }

  setupSocketHandlers() {
    this.ws.on('message', async (data, isBinary) => {
      try {
        if (isBinary) {
          await this.handleBinaryAudio(data);
        } else {
          const text = data.toString('utf8');
          const msg = JSON.parse(text);
          await this.handleJsonMessage(msg);
        }
      } catch (err) {
        console.error(`[ESP32 ${this.deviceId}] Lỗi xử lý gói tin:`, err.message);
      }
    });

    this.ws.on('close', () => {
      if (this.idleCloseTimer) clearTimeout(this.idleCloseTimer);
      if (this.inactivityFlushTimer) clearTimeout(this.inactivityFlushTimer);
      this.abortCurrentTurn('ws_closed');
      try { this.live?.close(); } catch {}
      this.live = null;
      this.mcpBridge.cleanup();
      this.log('Thiết bị đã ngắt kết nối kênh thoại.');
      this.eventBus?.emit('device_changed');
    });

    this.ws.on('error', (err) => {
      console.error(`[ESP32 ${this.deviceId}] Lỗi WebSocket:`, err.message);
    });
  }

  async handleJsonMessage(msg) {
    const type = msg?.type;
    if (!type) return;

    if (type === 'hello') {
      if (typeof msg.version === 'number' && msg.version > 0) {
        this.protocolVersion = msg.version;
      }

      this.sendJson({
        type: 'hello',
        version: this.protocolVersion,
        transport: 'websocket',
        session_id: this.sessionId,
        audio_params: {
          format: 'opus',
          sample_rate: 24000,
          channels: 1,
          frame_duration: FRAME_DURATION_MS
        }
      });

      this.log(`Đã bắt tay Hello (Protocol v${this.protocolVersion}, MCP=${Boolean(msg.features?.mcp)})`);
      this.resetIdleTimer(45000);

      if (msg.features?.mcp) {
        // Khởi tạo MCP bất đồng bộ để không làm chậm luồng bắt đầu nghe của ESP32
        this.mcpBridge.initializeAndDiscoverTools().then(() => {
          this.eventBus?.emit('device_changed');
          this.ensureLive(); // kết nối Gemini Live sớm để lúc nói không phải chờ
        });
      }
      this.eventBus?.emit('device_changed');
      return;
    }

    if (type === 'mcp') {
      this.mcpBridge.handleIncomingPayload(msg.payload);
      return;
    }

    if (type === 'abort') {
      this.log(`Nhận lệnh ngắt câu nói (reason=${msg.reason || 'user'})`);
      this.abortCurrentTurn(msg.reason || 'abort');
      return;
    }

    if (type === 'listen') {
      const state = msg.state;
      if (state === 'detect') {
        // ESP32 phát hiện từ khóa đánh thức ("Ni hao Xiao Zhi")
        const wakeText = msg.text || 'wake_word';
        this.log(`Phát hiện từ đánh thức: "${wakeText}"`);
        this.segmenter.reset(this.listeningMode);
        await this.playWakeWordGreeting();
        return;
      }

      if (state === 'start') {
        const cfg = loadConfig();
        this.segmenter.updateSettings({
          rmsThreshold: cfg.vadRmsThreshold,
          silenceMs: cfg.vadSilenceMs,
          minSpeechMs: cfg.vadMinSpeechMs
        });
        this.listeningMode = msg.mode || 'auto';
        this.isListening = true;
        this.segmenter.reset(this.listeningMode);
        this.resetIdleTimer(35000);
        this.log(`Bắt đầu thu âm (chế độ: ${this.listeningMode})`);
        this.ensureLive();
        return;
      }

      if (state === 'stop') {
        this.isListening = false;
        const pcm = this.segmenter.flush();
        if (pcm) {
          await this.processCompleteUtterance(pcm);
        }
        return;
      }
    }
  }

  async handleBinaryAudio(rawData) {
    if (!this.live && !this.liveConnecting) this.ensureLive();
    const liveOn = Boolean(this.live || this.liveConnecting);
    if (!this.isListening || (!liveOn && (this.isSpeaking || this.isProcessingTurn))) {
      return;
    }

    const unpacked = unpackIncomingAudioPacket(rawData, this.protocolVersion);
    if (!unpacked || !unpacked.opus || unpacked.opus.length === 0) return;

    let pcmBytes;
    try {
      const decoded = this.opusDecoder.decode(unpacked.opus);
      pcmBytes = Buffer.from(decoded);
    } catch {
      return;
    }

    if (!pcmBytes || pcmBytes.length < INPUT_FRAME_SAMPLES * 2) return;

    if (liveOn) {
      this.feedLive(pcmBytes);
      return;
    }

    const completeUtterancePcm = this.segmenter.pushPcmFrame(pcmBytes);
    const frameRms = Math.round(this.segmenter.lastRms || 0);

    // Chẩn đoán trực tiếp tín hiệu Micro ESP32 gửi về
    this.rxFrameCount++;
    if (frameRms > this.rxMaxRmsWindow) this.rxMaxRmsWindow = frameRms;

    if (this.segmenter.speaking && !this.speechLoggedThisTurn) {
      this.speechLoggedThisTurn = true;
      this.log(`🎤 Đang nghe thấy tiếng nói từ Mic ESP32 (RMS=${frameRms})...`);
    }

    if (this.rxFrameCount % 20 === 0) {
      this.eventBus?.emit('mic_level', {
        deviceId: this.deviceId,
        rms: this.rxMaxRmsWindow,
        speaking: this.segmenter.speaking
      });
      if (this.rxMaxRmsWindow === 0 && !this.zeroSignalWarned && this.rxFrameCount >= 40) {
        this.zeroSignalWarned = true;
        this.log(
          '⚠️ CẢNH BÁO: ESP32 đang gửi âm thanh nhưng biên độ Mic = 0! Hãy kiểm tra dây cắm INMP441 (WS=GPIO4, SCK=GPIO5, SD=GPIO6, VDD=3V3, GND và chân L/R nối GND).'
        );
      }
      this.rxMaxRmsWindow = 0;
    }

    // Bộ hẹn giờ chốt câu dự phòng nếu ESP32 ngắt luồng gói tin sau khi người dùng dừng nói
    if (this.inactivityFlushTimer) clearTimeout(this.inactivityFlushTimer);
    if (this.segmenter.speaking) {
      this.inactivityFlushTimer = setTimeout(async () => {
        if (this.segmenter.speaking && !this.isProcessingTurn) {
          const flushed = this.segmenter.flush();
          this.speechLoggedThisTurn = false;
          if (flushed) {
            await this.processCompleteUtterance(flushed);
          }
        }
      }, 900);
    }

    if (completeUtterancePcm) {
      if (this.inactivityFlushTimer) clearTimeout(this.inactivityFlushTimer);
      this.speechLoggedThisTurn = false;
      this.resetIdleTimer(60000);
      await this.processCompleteUtterance(completeUtterancePcm);
    }
  }

  // ==========================================================================
  // GEMINI LIVE (REAL-TIME)
  // ==========================================================================
  liveEnabled() {
    const cfg = loadConfig();
    if (cfg.liveMode === false) return false;
    if (!(cfg.geminiApiKey || '').trim()) return false;
    if (cfg.llmProvider === 'anthropic' || cfg.llmProvider === 'openai_compatible' || cfg.llmProvider === 'free') return false;
    if ((cfg.llmProvider || 'auto') === 'auto' && (cfg.anthropicApiKey || '').trim()) return false;
    return Date.now() >= this.liveFailedUntil;
  }

  ensureLive() {
    if (this.live || this.liveConnecting || this.ws.readyState !== 1 || !this.liveEnabled()) return this.liveConnecting;
    const cfg = loadConfig();
    const models = Array.from(new Set([cfg.liveModel, ...DEFAULT_LIVE_MODELS].filter(Boolean)));
    const live = new LiveVoice({
      apiKey: cfg.geminiApiKey.trim(),
      models,
      systemPrompt: buildLivePrompt(cfg),
      esp32Bridge: this.mcpBridge,
      opusEncoder: this.opusEncoder,
      cfg,
      handlers: {
        onTurnStart: (info) => this.onLiveTurnStart(info),
        onFrames: (frames) => this.enqueueLiveFrames(frames),
        onTurnComplete: (info) => this.onLiveTurnComplete(info),
        onInterrupted: () => {
          this.liveQueue.length = 0;
        },
        onToolActivity: (evt) => {
          this.log(`MCP Tool [${evt.phase}]: ${evt.tool}`, evt.args || evt.result || evt.error || '');
          this.eventBus?.emit('mcp_activity', { deviceId: this.deviceId, ...evt, time: new Date().toISOString() });
        },
        onClose: (code, reason) => {
          if (this.live === live) {
            this.log(`Gemini Live đã đóng (${code} ${reason}). Sẽ tự kết nối lại khi cần.`);
            this.live = null;
          }
        }
      }
    });
    const t0 = Date.now();
    this.liveConnecting = live
      .connect()
      .then((model) => {
        this.live = live;
        this.log(`⚡ Gemini Live sẵn sàng (${model}, ${Date.now() - t0}ms) - chế độ real-time`);
        // Đẩy phần âm thanh đã thu trong lúc đang kết nối
        for (const b of this.liveBuf) live.sendAudio(b);
        this.liveBuf = [];
      })
      .catch((err) => {
        this.log(`Gemini Live không dùng được (${err.message}) -> dùng chế độ thường trong 2 phút.`);
        this.liveFailedUntil = Date.now() + 120000;
        this.live = null;
        this.liveBuf = [];
      })
      .finally(() => {
        this.liveConnecting = null;
      });
    return this.liveConnecting;
  }

  feedLive(pcmBytes) {
    this.liveFramesIn++;
    // Khi AI đang nói (hoặc ngay sau đó) gửi khung im lặng để không bị vọng tiếng loa vào mic
    const muted = this.isSpeaking || Date.now() < this.micMuteUntil;
    const buf = muted ? Buffer.alloc(pcmBytes.length, 0) : pcmBytes;
    if (this.live) {
      this.live.sendAudio(buf);
    } else {
      this.liveBuf.push(buf);
      if (this.liveBuf.length > 80) this.liveBuf.shift();
    }
    if (this.liveFramesIn % 20 === 0) {
      let e = 0;
      for (let i = 0; i < pcmBytes.length; i += 2) {
        const v = pcmBytes.readInt16LE(i);
        e += v * v;
      }
      this.eventBus?.emit('mic_level', {
        deviceId: this.deviceId,
        rms: Math.round(Math.sqrt(e / (pcmBytes.length / 2))),
        speaking: !muted
      });
    }
    this.resetIdleTimer(60000);
  }

  onLiveTurnStart({ userText, latencyMs }) {
    if (userText) {
      this.log(`Người dùng nói: "${userText}"`);
      this.eventBus?.emit('chat_message', { role: 'user', deviceId: this.deviceId, text: userText, time: new Date().toISOString() });
      this.sendJson({ session_id: this.sessionId, type: 'stt', text: userText });
    }
    this.log(`⏱ Gemini Live bắt đầu trả lời sau ${latencyMs}ms kể từ khung âm thanh cuối`);
    this.liveTurnActive = true;
    this.isSpeaking = true;
    this.sendJson({ session_id: this.sessionId, type: 'llm', emotion: 'happy', text: VALID_EMOTIONS.happy });
    this.sendJson({ session_id: this.sessionId, type: 'tts', state: 'start' });
  }

  enqueueLiveFrames(frames) {
    this.liveQueue.push(...frames);
    if (!this.livePump) {
      this.livePump = this.runLivePump().finally(() => {
        this.livePump = null;
      });
    }
  }

  async runLivePump() {
    const PRE = 4; // gửi trước 240ms chống giật Wi-Fi
    let startWall = Date.now();
    let sent = 0;
    let ts = 0;
    let idleLoops = 0;
    // Chạy tới khi hết khung và lượt nói đã kết thúc
    while (this.ws.readyState === 1) {
      if (this.liveQueue.length === 0) {
        if (!this.liveTurnActive) break;
        idleLoops++;
        await sleep(10);
        // Mạng chập chờn: dựng lại đồng hồ để không phát dồn
        startWall = Date.now();
        sent = 0;
        continue;
      }
      idleLoops = 0;
      const frame = this.liveQueue.shift();
      this.sendBinaryAudio(frame, ts);
      ts += FRAME_DURATION_MS;
      sent++;
      if (sent > PRE) {
        const wait = (sent - PRE) * FRAME_DURATION_MS - (Date.now() - startWall);
        if (wait > 4) await sleep(wait);
      }
    }
  }

  async onLiveTurnComplete({ tailFrames, text, hadAudio }) {
    if (tailFrames?.length) this.enqueueLiveFrames(tailFrames);
    if (text) {
      this.log(`Gemini Live trả lời: "${text}"`);
      this.eventBus?.emit('chat_message', { role: 'assistant', deviceId: this.deviceId, text, time: new Date().toISOString() });
    }
    // Chờ phát hết âm thanh còn trong hàng đợi
    this.liveTurnActive = false;
    if (this.livePump) await this.livePump;

    // Phát nhạc nếu AI vừa gọi công cụ phát nhạc
    const music = takePendingMusic();
    if (music) {
      try {
        this.log(`🎵 Đang phát: ${music.title} - ${music.artist}`);
        if (!hadAudio) {
          this.isSpeaking = true;
          this.sendJson({ session_id: this.sessionId, type: 'tts', state: 'start' });
          await sleep(65);
        }
        const mp3 = await fetchPreviewMp3(music.previewUrl);
        const pcm = await decodeMp3ToInt16Mono24k(mp3);
        const frames = encodeInt16Mono24kToOpusFrames(pcm, this.opusEncoder);
        this.sendJson({ session_id: this.sessionId, type: 'tts', state: 'sentence_start', text: `${music.title} - ${music.artist}` });
        await this.streamOpusFramesPaced(frames, null);
        hadAudio = true;
      } catch (err) {
        this.log(`Không phát được nhạc: ${err.message}`);
      }
    }

    if (hadAudio || this.isSpeaking) {
      await sleep(180);
      this.isSpeaking = false;
      this.micMuteUntil = Date.now() + 400;
      this.sendJson({ session_id: this.sessionId, type: 'tts', state: 'stop' });
    }
    this.resetIdleTimer(35000);
  }

  abortCurrentTurn(reason = 'aborted') {
    this.liveQueue.length = 0;
    if (this.currentAbortController) {
      this.currentAbortController.abort(reason);
      this.currentAbortController = null;
    }
    if (this.isSpeaking) {
      this.isSpeaking = false;
      this.sendJson({
        session_id: this.sessionId,
        type: 'tts',
        state: 'stop'
      });
    }
    this.isProcessingTurn = false;
    this.segmenter.reset(this.listeningMode);
  }

  /**
   * Phát lời chào siêu nhanh (<30ms từ bộ nhớ đệm) khi người dùng gọi từ khóa đánh thức
   */
  async playWakeWordGreeting() {
    if (this.isSpeaking || this.isProcessingTurn) {
      this.abortCurrentTurn('wake_word');
    }

    const frames = await getWakeGreetingFrames(this.opusEncoder);
    if (frames.length === 0) return;

    const abortController = new AbortController();
    this.currentAbortController = abortController;
    this.isSpeaking = true;

    this.sendJson({
      session_id: this.sessionId,
      type: 'llm',
      emotion: 'happy',
      text: VALID_EMOTIONS.happy
    });
    this.sendJson({
      session_id: this.sessionId,
      type: 'tts',
      state: 'start'
    });

    await sleep(65);
    this.sendJson({
      session_id: this.sessionId,
      type: 'tts',
      state: 'sentence_start',
      text: WAKE_GREETING_TEXT
    });

    await this.streamOpusFramesPaced(frames, abortController.signal);

    if (!abortController.signal.aborted) {
      await sleep(140);
      this.isSpeaking = false;
      this.sendJson({
        session_id: this.sessionId,
        type: 'tts',
        state: 'stop'
      });
      this.isListening = true;
      this.segmenter.reset(this.listeningMode);
      this.resetIdleTimer(30000);
    }
  }

  /**
   * Truyền các khung Opus 60ms xuống ESP32 theo nhịp đồng hồ thực để không tràn hàng đợi 40 gói trên ESP32
   */
  async streamOpusFramesPaced(frames, abortSignal) {
    const PREBUFFER_FRAMES = 4; // Gửi trước 240ms để chống giật mạng Wi-Fi
    const startWall = Date.now();
    let ts = 0;

    for (let i = 0; i < frames.length; i++) {
      if (abortSignal?.aborted || this.ws.readyState !== 1) break;

      this.sendBinaryAudio(frames[i], ts);
      ts += FRAME_DURATION_MS;

      if (i >= PREBUFFER_FRAMES) {
        const targetElapsed = (i - PREBUFFER_FRAMES + 1) * FRAME_DURATION_MS;
        const actualElapsed = Date.now() - startWall;
        const waitMs = targetElapsed - actualElapsed;
        if (waitMs > 4) {
          await sleep(waitMs);
        }
      }
    }
  }

  /**
   * Luồng xử lý chính: PCM -> STT -> Claude + MCP (Streaming) -> TTS -> Opus ESP32
   */
  async processCompleteUtterance(pcmBuffer) {
    if (this.isProcessingTurn) return;
    this.isProcessingTurn = true;

    const abortController = new AbortController();
    this.currentAbortController = abortController;
    const signal = abortController.signal;

    try {
      const durationSec = (pcmBuffer.length / (16000 * 2)).toFixed(2);
      this.log(`Đang nhận diện giọng nói (${durationSec}s)...`);

      this.sendJson({
        session_id: this.sessionId,
        type: 'llm',
        emotion: 'thinking',
        text: VALID_EMOTIONS.thinking
      });

      const tStart = Date.now();
      const userText = await transcribePcm16k(pcmBuffer);
      this.log(`⏱ Nhận dạng giọng nói mất ${Date.now() - tStart}ms`);
      if (signal.aborted) return;

      if (!userText || userText.length < 1) {
        this.log('Không nhận diện được lời nói rõ ràng, tiếp tục lắng nghe.');
        this.sendJson({
          session_id: this.sessionId,
          type: 'llm',
          emotion: 'neutral',
          text: VALID_EMOTIONS.neutral
        });
        this.isProcessingTurn = false;
        this.isListening = true;
        this.segmenter.reset(this.listeningMode);
        this.resetIdleTimer(30000);
        return;
      }

      this.log(`Người dùng nói: "${userText}"`);
      this.eventBus?.emit('chat_message', {
        role: 'user',
        deviceId: this.deviceId,
        text: userText,
        time: new Date().toISOString()
      });

      // Hiển thị câu vừa nói lên màn hình TFT 240x240 của ESP32
      this.sendJson({
        session_id: this.sessionId,
        type: 'stt',
        text: userText
      });

      // Hàng đợi tổng hợp TTS song song trong khi Claude đang viết các câu tiếp theo
      const ttsQueue = [];
      let ttsStartSent = false;

      const playbackChainPromise = (async () => {
        while (true) {
          if (signal.aborted) break;
          if (ttsQueue.length === 0) {
            await sleep(20);
            continue;
          }
          const item = ttsQueue.shift();
          if (item === null) break; // Tín hiệu kết thúc lượt nói

          const { sentence, framesPromise } = item;
          let synthResult;
          try {
            synthResult = await framesPromise;
          } catch (ttsErr) {
            console.error('[TTS] Lỗi tổng hợp câu:', ttsErr.message);
            continue;
          }

          if (signal.aborted || !synthResult?.frames?.length) continue;

          if (!ttsStartSent) {
            ttsStartSent = true;
            this.isSpeaking = true;
            this.sendJson({
              session_id: this.sessionId,
              type: 'tts',
              state: 'start'
            });
            await sleep(65); // Đợi ESP32 chuyển sang kDeviceStateSpeaking
          }

          this.sendJson({
            session_id: this.sessionId,
            type: 'tts',
            state: 'sentence_start',
            text: sentence
          });

          await this.streamOpusFramesPaced(synthResult.frames, signal);
        }
      })();

      const { replyText, updatedHistory } = await streamClaudeWithMcp({
        userText,
        conversationHistory: this.conversationHistory,
        esp32Bridge: this.mcpBridge,
        abortSignal: signal,
        onEmotion: (emotion, emoji) => {
          if (signal.aborted) return;
          this.sendJson({
            session_id: this.sessionId,
            type: 'llm',
            emotion,
            text: emoji
          });
        },
        onSentence: (sentence) => {
          if (signal.aborted) return;
          if (!this._firstSentenceLogged) {
            this._firstSentenceLogged = true;
            this.log(`⏱ Câu trả lời đầu tiên sau ${Date.now() - tStart}ms (tính từ lúc bắt đầu nhận dạng)`);
          }
          // Khởi chạy TTS ngay lập tức ở chế độ nền cho câu vừa tách được!
          const framesPromise = synthesizeSentenceToOpusFrames(sentence, this.opusEncoder);
          ttsQueue.push({ sentence, framesPromise });
        },
        onToolActivity: (evt) => {
          this.log(`MCP Tool [${evt.phase}]: ${evt.tool}`, evt.args || evt.result || evt.error || '');
          this.eventBus?.emit('mcp_activity', {
            deviceId: this.deviceId,
            ...evt,
            time: new Date().toISOString()
          });
        }
      });

      this._firstSentenceLogged = false;
      this.conversationHistory = updatedHistory;

      if (replyText) {
        this.log(`Claude trả lời: "${replyText}"`);
        this.eventBus?.emit('chat_message', {
          role: 'assistant',
          deviceId: this.deviceId,
          text: replyText,
          time: new Date().toISOString()
        });
      }

      // Đánh dấu hết câu để luồng phát hoàn tất
      ttsQueue.push(null);
      await playbackChainPromise;

      const music = takePendingMusic();
      if (music && !signal.aborted) {
        try {
          this.log(`🎵 Đang phát: ${music.title} - ${music.artist}`);
          const mp3 = await fetchPreviewMp3(music.previewUrl);
          const pcm = await decodeMp3ToInt16Mono24k(mp3);
          const frames = encodeInt16Mono24kToOpusFrames(pcm, this.opusEncoder);
          if (!ttsStartSent) {
            ttsStartSent = true;
            this.isSpeaking = true;
            this.sendJson({ session_id: this.sessionId, type: 'tts', state: 'start' });
            await sleep(65);
          }
          this.sendJson({ session_id: this.sessionId, type: 'tts', state: 'sentence_start', text: `${music.title} - ${music.artist}` });
          await this.streamOpusFramesPaced(frames, signal);
        } catch (musicErr) {
          this.log(`Không phát được nhạc: ${musicErr.message}`);
        }
      }

      if (!signal.aborted && ttsStartSent) {
        await sleep(180);
        this.isSpeaking = false;
        this.sendJson({
          session_id: this.sessionId,
          type: 'tts',
          state: 'stop'
        });
      }
    } catch (err) {
      if (!signal.aborted) {
        console.error(`[ESP32 ${this.deviceId}] Lỗi xử lý hội thoại:`, err);
        this.log(`Lỗi: ${err.message}`);
      }
    } finally {
      if (!signal.aborted) {
        this.isSpeaking = false;
        this.isProcessingTurn = false;
        this.isListening = this.listeningMode !== 'manual';
        this.segmenter.reset(this.listeningMode);
        this.resetIdleTimer(35000);
      }
    }
  }

  getSummary() {
    return {
      sessionId: this.sessionId,
      deviceId: this.deviceId,
      clientId: this.clientId,
      remoteIp: this.remoteIp,
      protocolVersion: this.protocolVersion,
      connectedAt: this.connectedAt,
      isListening: this.isListening,
      isSpeaking: this.isSpeaking,
      boardInfo: this.mcpBridge.deviceInfo,
      mcpTools: this.mcpBridge.tools.map((t) => ({
        name: t.originalName,
        claudeName: t.claudeName,
        description: t.description
      }))
    };
  }
}
