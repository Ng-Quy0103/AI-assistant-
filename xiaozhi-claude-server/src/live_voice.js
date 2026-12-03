import WebSocket from 'ws';
import { loadMemories } from './config.js';
import { collectAllToolsForTurn } from './mcp_hub.js';
import { sanitizeSchemaForGemini } from './claude_agent.js';
import { OUTPUT_FRAME_SAMPLES } from './audio.js';

// Gemini Live API: âm thanh vào -> âm thanh ra qua 1 kết nối WebSocket (độ trễ ~0.5s, không qua nhận dạng/đọc riêng).
const LIVE_URL = (key) =>
  `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`;

export const DEFAULT_LIVE_MODELS = [
  'gemini-3.1-flash-live-preview',
  'gemini-3.8-live',
  'gemini-4-live',
  'gemini-2.5-flash-native-audio-latest'
];

export function buildLivePrompt(cfg) {
  let base = cfg.systemPrompt || '';
  // Bỏ quy tắc "thẻ cảm xúc" vì ở chế độ giọng nói trực tiếp AI sẽ đọc to thẻ đó
  base = base.replace(/1\.\s*Bắt đầu câu trả lời[\s\S]*?(?=\n\s*2\.)/, '');
  let prompt = base;
  prompt += `\n\nĐÂY LÀ HỘI THOẠI GIỌNG NÓI TRỰC TIẾP: nói tự nhiên như người thật, trả lời ngay vào trọng tâm, tối đa 2 câu ngắn, không lan man, không đổi chủ đề. TUYỆT ĐỐI không đọc ra thẻ cảm xúc dạng [happy], không đọc ký hiệu markdown. Luôn nói tiếng Việt trừ khi người dùng yêu cầu ngôn ngữ khác.`;
  prompt += `\nTỐC ĐỘ LÀ ƯU TIÊN SỐ 1: câu hỏi kiến thức thông thường (địa lý, lịch sử, toán, khoa học, trò chuyện) phải TRẢ LỜI NGAY từ hiểu biết của bạn, KHÔNG gọi công cụ. NHƯNG khi được hỏi về một công ty, tổ chức, người, sản phẩm, địa điểm cụ thể, tin tức, giá cả, sự kiện hoặc bất cứ thứ gì bạn không chắc chắn, BẮT BUỘC gọi builtin__web_search để tra Internet như Google (cần chi tiết thì gọi thêm builtin__read_webpage với đường dẫn kết quả hoặc đường dẫn người dùng đưa). TUYỆT ĐỐI không được nói "không biết/không có thông tin" khi chưa tra cứu. Dù tra được nhiều thông tin, vẫn chỉ nói tóm tắt tối đa 3 câu ngắn (dưới 12 giây), người dùng hỏi thêm thì mới nói tiếp. Chỉ gọi công cụ thời tiết/ngày giờ khi được hỏi đúng việc đó.`;
  prompt += `\nNếu người dùng muốn nghe/bật/phát nhạc, bài hát hoặc ca sĩ, BẮT BUỘC gọi công cụ builtin__play_music với tên bài/ca sĩ (chỉ phát được bản nghe thử khoảng 30 giây), rồi nói ngắn gọn bạn sẽ phát bài nào. Khi người dùng nói "Sơn Tùng MTP" nghĩa là ca sĩ Sơn Tùng M-TP. Nếu không nghe rõ thì hỏi lại ngắn gọn.`;
  const knowledge = (cfg.knowledge || '').trim();
  if (knowledge) {
    prompt += `\n\nKIẾN THỨC RIÊNG ĐƯỢC HUẤN LUYỆN (ưu tiên dùng khi trả lời, đúng hơn kiến thức chung):\n${knowledge}`;
  }
  const memories = loadMemories();
  if (memories.length > 0) {
    prompt += `\n\nGHI NHỚ VỀ NGƯỜI DÙNG HIỆN TẠI:\n${memories.slice(-20).map((m) => `- ${m.content}`).join('\n')}`;
  }
  return prompt;
}

export class LiveVoice {
  /**
   * @param {object} o
   * @param {string} o.apiKey
   * @param {string[]} o.models
   * @param {string} o.systemPrompt
   * @param {object} o.esp32Bridge   Cầu MCP của mạch (có thể null)
   * @param {object} o.opusEncoder   Bộ mã hóa Opus 24kHz
   * @param {object} o.cfg
   * @param {object} o.handlers      onTurnStart, onFrames(frames), onTurnComplete, onInterrupted, onInputText, onOutputText, onToolActivity, onClose
   */
  constructor(o) {
    this.o = o;
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.model = null;
    this.resid = Buffer.alloc(0);
    this.turnStarted = false;
    this.inputText = '';
    this.outputText = '';
    this.lastAudioSentAt = 0;
    this.lastTurnEndAt = 0;
  }

  _declarations() {
    const registry = collectAllToolsForTurn(this.o.esp32Bridge, null);
    return Array.from(registry.values()).map((t) => ({
      name: t.claudeName,
      description: t.description,
      parameters: sanitizeSchemaForGemini(t.input_schema)
    }));
  }

  _openOne(model, timeoutMs = 7000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(LIVE_URL(this.o.apiKey));
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error(`Live (${model}) quá thời gian chờ thiết lập`)), timeoutMs);

      ws.on('open', () => {
        const decls = this._declarations();
        const setup = {
          model: `models/${model}`,
          generationConfig: {
            responseModalities: ['AUDIO'],
            temperature: Number(this.o.cfg.temperature ?? 0.6),
            speechConfig: {
              voiceConfig: { prebuiltVoiceConfig: { voiceName: this.o.cfg.liveVoice || 'Kore' } }
            }
          },
          systemInstruction: { parts: [{ text: this.o.systemPrompt }] },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          realtimeInputConfig: {
            automaticActivityDetection: {
              endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
              silenceDurationMs: Number(this.o.cfg.liveSilenceMs || 500)
            }
          }
        };
        if (decls.length > 0) setup.tools = [{ functionDeclarations: decls }];
        ws.send(JSON.stringify({ setup }));
      });

      ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.setupComplete && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(ws);
          return;
        }
        if (settled && this.ws === ws) this._onMessage(msg);
      });

      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        if (!settled) {
          fail(new Error(`Live (${model}) đóng kết nối ${code} ${reason?.toString().slice(0, 160) || ''}`));
          return;
        }
        if (this.ws === ws) {
          this.ready = false;
          this.o.handlers.onClose?.(code, reason?.toString() || '');
        }
      });
      ws.on('error', (err) => fail(err));
    });
  }

  async connect() {
    let lastErr = null;
    const models = Array.from(new Set(this.o.models));
    for (const model of models) {
      if (this.closed) throw new Error('Đã đóng');
      try {
        const ws = await this._openOne(model);
        this.ws = ws;
        this.model = model;
        this.ready = true;
        return model;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('Không kết nối được Gemini Live');
  }

  sendAudio(pcm16kBuffer) {
    if (!this.ready || !this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(
      JSON.stringify({
        realtimeInput: { audio: { data: pcm16kBuffer.toString('base64'), mimeType: 'audio/pcm;rate=16000' } }
      })
    );
    this.lastAudioSentAt = Date.now();
    return true;
  }

  _encodeAvailable(final = false) {
    const frameBytes = OUTPUT_FRAME_SAMPLES * 2;
    const frames = [];
    while (this.resid.length >= frameBytes || (final && this.resid.length > 0)) {
      let chunk = this.resid.subarray(0, frameBytes);
      this.resid = this.resid.subarray(chunk.length);
      if (chunk.length < frameBytes) {
        const padded = Buffer.alloc(frameBytes, 0);
        chunk.copy(padded);
        chunk = padded;
      }
      frames.push(Buffer.from(this.o.opusEncoder.encode(Buffer.from(chunk), OUTPUT_FRAME_SAMPLES)));
    }
    if (final) {
      // 1 khung im lặng cuối để bộ giải mã I2S của mạch kết thúc êm
      frames.push(Buffer.from(this.o.opusEncoder.encode(Buffer.alloc(frameBytes, 0), OUTPUT_FRAME_SAMPLES)));
    }
    return frames;
  }

  async _onMessage(msg) {
    const h = this.o.handlers;
    try {
      if (msg.toolCall?.functionCalls) {
        await this._handleToolCall(msg.toolCall.functionCalls);
        return;
      }
      if (msg.goAway) {
        h.onClose?.(1000, 'goAway');
        return;
      }
      const sc = msg.serverContent;
      if (!sc) return;

      if (sc.interrupted) {
        this.resid = Buffer.alloc(0);
        this.turnStarted = false;
        h.onInterrupted?.();
        return;
      }
      if (sc.inputTranscription?.text) this.inputText += sc.inputTranscription.text;
      if (sc.outputTranscription?.text) this.outputText += sc.outputTranscription.text;

      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data) {
          if (!this.turnStarted) {
            this.turnStarted = true;
            h.onTurnStart?.({ userText: this.inputText.trim(), latencyMs: Date.now() - this.lastAudioSentAt });
            this.inputText = '';
          }
          this.resid = Buffer.concat([this.resid, Buffer.from(part.inlineData.data, 'base64')]);
          const frames = this._encodeAvailable(false);
          if (frames.length > 0) h.onFrames?.(frames);
        }
      }

      if (sc.turnComplete) {
        const tail = this._encodeAvailable(true);
        const text = this.outputText.trim();
        const userText = this.inputText.trim();
        const hadAudio = this.turnStarted;
        this.turnStarted = false;
        this.outputText = '';
        this.inputText = '';
        this.lastTurnEndAt = Date.now();
        await h.onTurnComplete?.({ tailFrames: hadAudio ? tail : [], text, userText, hadAudio });
      }
    } catch (err) {
      console.error('[Live] Lỗi xử lý tin nhắn:', err.message);
    }
  }

  async _handleToolCall(calls) {
    const h = this.o.handlers;
    const registry = collectAllToolsForTurn(this.o.esp32Bridge, h.onToolActivity);
    const responses = [];
    for (const call of calls) {
      const tool = registry.get(call.name);
      let output;
      if (!tool) {
        output = `Lỗi: không có công cụ ${call.name}`;
      } else {
        try {
          output = await tool.execute(call.args || {});
        } catch (err) {
          output = `Lỗi khi chạy công cụ: ${err.message}`;
          h.onToolActivity?.({ phase: 'error', tool: call.name, error: err.message });
        }
      }
      responses.push({
        id: call.id,
        name: call.name,
        response: { output: typeof output === 'string' ? output : JSON.stringify(output) }
      });
    }
    if (this.ws?.readyState === 1) {
      this.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
    }
  }

  close() {
    this.closed = true;
    this.ready = false;
    try { this.ws?.close(); } catch {}
  }
}
