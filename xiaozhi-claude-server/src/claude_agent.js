import Anthropic from '@anthropic-ai/sdk';
import { loadConfig, loadMemories } from './config.js';
import { collectAllToolsForTurn } from './mcp_hub.js';
import { geminiModelOrder, markGeminiModelBad, geminiGenerationExtras, timeoutSignal } from './gemini_models.js';

export const VALID_EMOTIONS = {
  neutral: '😐',
  happy: '🙂',
  laughing: '😆',
  funny: '😂',
  sad: '😔',
  angry: '😠',
  crying: '😭',
  loving: '😍',
  embarrassed: '😳',
  surprised: '😮',
  shocked: '😱',
  thinking: '🤔',
  winking: '😉',
  cool: '😎',
  relaxed: '😌',
  delicious: '🤤',
  kissy: '😘',
  confident: '😏',
  sleepy: '😴',
  silly: '😜',
  confused: '🙄'
};

export class StreamingSentenceSplitter {
  constructor({ onEmotion, onSentence }) {
    this.buffer = '';
    this.emotionChecked = false;
    this.onEmotion = onEmotion;
    this.onSentence = onSentence;
  }

  push(chunk) {
    if (!chunk) return;
    this.buffer += chunk;

    if (!this.emotionChecked) {
      const trimmed = this.buffer.trimStart();
      if (trimmed.startsWith('[')) {
        const closeIdx = trimmed.indexOf(']');
        if (closeIdx === -1 && trimmed.length < 22) {
          return;
        }
        if (closeIdx > 1 && closeIdx < 22) {
          const tag = trimmed.slice(1, closeIdx).toLowerCase().trim();
          if (VALID_EMOTIONS[tag]) {
            this.onEmotion?.(tag, VALID_EMOTIONS[tag]);
          }
          this.buffer = trimmed.slice(closeIdx + 1).trimStart();
        }
        this.emotionChecked = true;
      } else if (trimmed.length >= 3) {
        this.emotionChecked = true;
      }
    }

    while (true) {
      const splitIdx = this.findSentenceBoundary(this.buffer);
      if (splitIdx === -1) break;

      const sentence = this.buffer.slice(0, splitIdx + 1).trim();
      this.buffer = this.buffer.slice(splitIdx + 1).trimStart();

      const cleaned = sentence.replace(/\[([a-z_]+)\]/gi, (_, tag) => {
        const lower = tag.toLowerCase();
        if (VALID_EMOTIONS[lower]) this.onEmotion?.(lower, VALID_EMOTIONS[lower]);
        return '';
      }).trim();

      if (cleaned) {
        this.onSentence?.(cleaned);
      }
    }
  }

  findSentenceBoundary(text) {
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n') {
        if (i >= 4) return i;
        continue;
      }
      if (ch === '!' || ch === '?' || ch === '…' || ch === ';') {
        if (i >= 10) return i;
      }
      if (ch === '.') {
        if (i < 12) continue;
        const prev = text[i - 1] || '';
        const next = text[i + 1] || '';
        if (/\d/.test(prev) && /\d/.test(next)) continue;
        if (next === '' && i < text.length - 1) continue;
        if (next === ' ' || next === '\n' || next === '"') {
          return i;
        }
      }
    }
    return -1;
  }

  flush() {
    const remaining = this.buffer
      .replace(/\[([a-z_]+)\]/gi, (_, tag) => {
        const lower = tag.toLowerCase();
        if (VALID_EMOTIONS[lower]) this.onEmotion?.(lower, VALID_EMOTIONS[lower]);
        return '';
      })
      .trim();
    this.buffer = '';
    if (remaining) {
      this.onSentence?.(remaining);
    }
  }
}

function buildFullSystemPrompt(cfg) {
  let prompt = cfg.systemPrompt || '';
  prompt += `\n\nQUY TẮC BỔ SUNG BẮT BUỘC: (1) Trả lời ĐÚNG trọng tâm điều người dùng vừa nói, tối đa 2 câu ngắn, không lan man, không đổi chủ đề. (2) Nếu người dùng muốn nghe/bật/phát nhạc hoặc bài hát hoặc ca sĩ, BẮT BUỘC gọi công cụ builtin__play_music với tên bài/ca sĩ (nhớ: chỉ phát được bản nghe thử khoảng 30 giây). (3) Câu nói được chép từ giọng nói nên có thể sai chính tả; hãy hiểu theo nghĩa gần nhất (ví dụ "Sơn Tùng MTP" là ca sĩ Sơn Tùng M-TP). Nếu thật sự không hiểu thì hỏi lại ngắn gọn. (4) Khi được hỏi về công ty, tổ chức, người, sản phẩm, tin tức, giá cả hoặc bất cứ thứ gì bạn không chắc, BẮT BUỘC gọi builtin__web_search để tra Internet như Google (cần chi tiết thì gọi builtin__read_webpage); không được nói "không biết" khi chưa tra cứu.`;
  const knowledge = (cfg.knowledge || '').trim();
  if (knowledge) {
    prompt += `

KIẾN THỨC RIÊNG ĐƯỢC HUẤN LUYỆN (ưu tiên dùng khi trả lời, đúng hơn kiến thức chung):
${knowledge}`;
  }
  const memories = loadMemories();
  if (memories.length > 0) {
    const recent = memories.slice(-20).map((m) => `- ${m.content}`).join('\n');
    prompt += `\n\nGHI NHỚ VỀ NGƯỜI DÙNG HIỆN TẠI:\n${recent}`;
  }
  return prompt;
}

/**
 * Chuẩn hóa JSON Schema cho Gemini Native Tool Declarations (bỏ additionalProperties / default không tương thích)
 */
export function sanitizeSchemaForGemini(schema) {
  if (!schema || typeof schema !== 'object') {
    return { type: 'OBJECT', properties: {} };
  }
  const props = {};
  for (const [k, v] of Object.entries(schema.properties || {})) {
    if (!v || typeof v !== 'object') continue;
    const propCopy = {
      type: String(v.type || 'string').toUpperCase(),
      description: v.description || ''
    };
    if (Array.isArray(v.enum)) propCopy.enum = v.enum;
    props[k] = propCopy;
  }
  const out = {
    type: 'OBJECT',
    properties: props
  };
  if (Array.isArray(schema.required) && schema.required.length > 0) {
    out.required = schema.required;
  }
  return out;
}

export function resolveProviderAndKey(cfg) {
  const pref = cfg.llmProvider || 'auto';
  const anthropicKey = (cfg.anthropicApiKey || '').trim();
  const geminiKey = (cfg.geminiApiKey || '').trim();
  const openaiKey = (cfg.openaiCompatibleApiKey || '').trim();

  // Tránh model cũ đã ngừng cấp như gemini-2.5-flash cho tài khoản mới
  let gModel = (cfg.geminiModel || 'gemini-3-flash-preview').trim();
  if (gModel === 'gemini-2.5-flash' || gModel === 'gemini-1.5-flash') {
    gModel = 'gemini-3-flash-preview';
  }

  const freeDescriptor = {
    mode: 'openai_compatible',
    label: `Free AI (${cfg.freeAiModel || 'openai-fast'} - Không cần Key)`,
    apiKey: '',
    completionsUrl: cfg.freeAiEndpoint || 'https://text.pollinations.ai/openai',
    model: cfg.freeAiModel || 'openai-fast',
    isFree: true
  };

  const geminiDescriptor = {
    mode: 'gemini_native',
    label: `Google Gemini Pro (${gModel})`,
    apiKey: geminiKey,
    model: gModel,
    isFree: false
  };

  const anthropicDescriptor = anthropicKey.startsWith('sk-or-')
    ? {
        mode: 'openai_compatible',
        label: `OpenRouter (${cfg.claudeModel})`,
        apiKey: anthropicKey,
        completionsUrl: `${(cfg.openaiCompatibleBaseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/chat/completions`,
        model: cfg.claudeModel.includes('/') ? cfg.claudeModel : `anthropic/${cfg.claudeModel}`,
        isFree: false
      }
    : {
        mode: 'anthropic',
        label: `Anthropic Claude (${cfg.claudeModel || 'claude-sonnet-4-20250514'})`,
        apiKey: anthropicKey,
        baseUrl: (cfg.anthropicBaseUrl || 'https://api.anthropic.com').trim(),
        model: cfg.claudeModel || 'claude-sonnet-4-20250514',
        isFree: false
      };

  const openaiCompatDescriptor = {
    mode: 'openai_compatible',
    label: `OpenAI-Compatible (${cfg.claudeModel})`,
    apiKey: openaiKey,
    completionsUrl: `${(cfg.openaiCompatibleBaseUrl || 'https://openrouter.ai/api/v1').replace(/\/+$/, '')}/chat/completions`,
    model: cfg.claudeModel || 'anthropic/claude-sonnet-4',
    isFree: false
  };

  if (pref === 'free') return freeDescriptor;
  if (pref === 'gemini') return geminiKey ? geminiDescriptor : freeDescriptor;
  if (pref === 'anthropic') return anthropicKey ? anthropicDescriptor : freeDescriptor;
  if (pref === 'openai_compatible') return openaiKey ? openaiCompatDescriptor : freeDescriptor;

  // Chế độ 'auto': Ưu tiên Claude hoặc Gemini nếu đã nhập Key, không có Key chạy Free AI
  if (anthropicKey) return anthropicDescriptor;
  if (geminiKey) return geminiDescriptor;
  if (openaiKey) return openaiCompatDescriptor;
  return freeDescriptor;
}

/**
 * Chạy lượt hội thoại bằng Google Gemini Native v1beta API
 * Bảo toàn đầy đủ thoughtSignature khi gọi MCP Tools nhiều bước & tự động đổi sang model Gemini dự phòng nếu 503!
 */
async function runGeminiNativeTurn({
  resolved,
  cfg,
  systemPrompt,
  historyMessages,
  toolRegistry,
  splitter,
  onToolActivity,
  abortSignal
}) {
  const toolEntries = Array.from(toolRegistry.values());
  const functionDeclarations = toolEntries.map((t) => ({
    name: t.claudeName,
    description: t.description,
    parameters: sanitizeSchemaForGemini(t.input_schema)
  }));

  const contents = historyMessages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }]
  }));

  const fallbackModels = geminiModelOrder(resolved.model);

  let fullAssistantText = '';

  for (let round = 0; round < 6; round++) {
    if (abortSignal?.aborted) break;

    const reqBody = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: {
        temperature: Number(cfg.temperature ?? 0.6),
        maxOutputTokens: cfg.maxTokens || 1024
      }
    };
    if (functionDeclarations.length > 0) {
      reqBody.tools = [{ functionDeclarations }];
    }

    let data = null;
    let lastErr = null;

    for (const candidateModel of fallbackModels) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${candidateModel}:generateContent?key=${encodeURIComponent(resolved.apiKey)}`;
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...reqBody,
            generationConfig: { ...reqBody.generationConfig, ...geminiGenerationExtras(candidateModel) }
          }),
          signal: timeoutSignal(12000, abortSignal)
        });
      } catch (fetchErr) {
        if (abortSignal?.aborted) throw fetchErr;
        markGeminiModelBad(candidateModel, 503);
        lastErr = new Error(`Gemini (${candidateModel}) quá chậm/không phản hồi`);
        continue;
      }

      if (res.ok) {
        data = await res.json();
        break;
      }
      markGeminiModelBad(candidateModel, res.status);

      const errTxt = await res.text();
      lastErr = new Error(`Gemini (${candidateModel}) HTTP ${res.status}: ${errTxt.slice(0, 220)}`);
      // Nếu lỗi quá tải tạm thời (503/429) hoặc 404 model cũ -> thử ngay model Gemini kế tiếp!
      if (res.status !== 503 && res.status !== 429 && res.status !== 404) {
        break;
      }
    }

    if (!data) {
      throw lastErr || new Error('Không thể gọi Gemini API');
    }

    const candidateContent = data?.candidates?.[0]?.content;
    if (!candidateContent || !Array.isArray(candidateContent.parts)) {
      break;
    }

    // Giữ nguyên toàn bộ parts (bao gồm cả thoughtSignature của Gemini 3!)
    contents.push(candidateContent);

    const functionCallParts = [];
    for (const part of candidateContent.parts) {
      if (part.text) {
        fullAssistantText += part.text;
        splitter.push(part.text);
      }
      if (part.functionCall) {
        functionCallParts.push(part.functionCall);
      }
    }

    if (functionCallParts.length === 0) {
      break;
    }

    splitter.onEmotion?.('thinking', VALID_EMOTIONS.thinking);

    const responseParts = await Promise.all(
      functionCallParts.map(async (fc) => {
        const handler = toolRegistry.get(fc.name);
        if (!handler) {
          return {
            functionResponse: {
              name: fc.name,
              response: { error: `Không tìm thấy công cụ MCP: ${fc.name}` }
            }
          };
        }
        try {
          const resultStr = await handler.execute(fc.args || {});
          return {
            functionResponse: {
              name: fc.name,
              response: { result: String(resultStr) }
            }
          };
        } catch (err) {
          onToolActivity?.({ phase: 'error', tool: handler.originalName, error: err.message });
          return {
            functionResponse: {
              name: fc.name,
              response: { error: err.message }
            }
          };
        }
      })
    );

    contents.push({
      role: 'user',
      parts: responseParts
    });
  }

  splitter.flush();
  return fullAssistantText.replace(/\[[a-z_]+\]/gi, '').trim();
}

async function runAnthropicTurn({
  resolved,
  cfg,
  systemPrompt,
  historyMessages,
  toolRegistry,
  splitter,
  onToolActivity,
  abortSignal
}) {
  const client = new Anthropic({
    apiKey: resolved.apiKey,
    baseURL: resolved.baseUrl
  });

  const toolEntries = Array.from(toolRegistry.values());
  const anthropicTools = toolEntries.map((t, idx) => {
    const def = {
      name: t.claudeName,
      description: t.description,
      input_schema: t.input_schema
    };
    if (cfg.enablePromptCaching && idx === toolEntries.length - 1) {
      def.cache_control = { type: 'ephemeral' };
    }
    return def;
  });

  const systemBlocks = cfg.enablePromptCaching
    ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }]
    : systemPrompt;

  const workingMessages = [...historyMessages];
  let fullAssistantText = '';

  for (let round = 0; round < 6; round++) {
    if (abortSignal?.aborted) break;

    const params = {
      model: resolved.model,
      max_tokens: cfg.maxTokens || 1024,
      temperature: Number(cfg.temperature ?? 0.6),
      system: systemBlocks,
      messages: workingMessages
    };
    if (anthropicTools.length > 0) {
      params.tools = anthropicTools;
    }

    const stream = client.messages.stream(params, { signal: abortSignal });

    stream.on('text', (textDelta) => {
      fullAssistantText += textDelta;
      splitter.push(textDelta);
    });

    const finalMessage = await stream.finalMessage();
    workingMessages.push({
      role: 'assistant',
      content: finalMessage.content
    });

    const toolUses = (finalMessage.content || []).filter((b) => b.type === 'tool_use');
    if (toolUses.length === 0 || finalMessage.stop_reason !== 'tool_use') {
      break;
    }

    splitter.onEmotion?.('thinking', VALID_EMOTIONS.thinking);

    const toolResults = await Promise.all(
      toolUses.map(async (tu) => {
        const handler = toolRegistry.get(tu.name);
        if (!handler) {
          return {
            type: 'tool_result',
            tool_use_id: tu.id,
            is_error: true,
            content: `Không tìm thấy công cụ MCP: ${tu.name}`
          };
        }
        try {
          const resultStr = await handler.execute(tu.input || {});
          return {
            type: 'tool_result',
            tool_use_id: tu.id,
            content: String(resultStr)
          };
        } catch (err) {
          onToolActivity?.({ phase: 'error', tool: handler.originalName, error: err.message });
          return {
            type: 'tool_result',
            tool_use_id: tu.id,
            is_error: true,
            content: `Lỗi thực thi MCP (${handler.originalName}): ${err.message}`
          };
        }
      })
    );

    workingMessages.push({
      role: 'user',
      content: toolResults
    });
  }

  splitter.flush();
  return fullAssistantText.replace(/\[[a-z_]+\]/gi, '').trim();
}

async function runOpenAiCompatibleTurn({
  resolved,
  cfg,
  systemPrompt,
  historyMessages,
  toolRegistry,
  splitter,
  onToolActivity,
  abortSignal
}) {
  const toolEntries = Array.from(toolRegistry.values());
  const openAiTools = toolEntries.map((t) => ({
    type: 'function',
    function: {
      name: t.claudeName,
      description: t.description,
      parameters: t.input_schema
    }
  }));

  const workingMessages = [
    { role: 'system', content: systemPrompt },
    ...historyMessages.map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
    }))
  ];

  let fullAssistantText = '';

  for (let round = 0; round < 6; round++) {
    if (abortSignal?.aborted) break;

    const body = {
      model: resolved.model,
      messages: workingMessages,
      max_tokens: cfg.maxTokens || 1024,
      temperature: Number(cfg.temperature ?? 0.6),
      stream: true
    };
    if (openAiTools.length > 0) {
      body.tools = openAiTools;
    }

    const headers = { 'Content-Type': 'application/json' };
    if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`;

    const res = await fetch(resolved.completionsUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: abortSignal
    });

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`API lỗi (${res.status}): ${errText.slice(0, 300)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    let roundText = '';
    const toolCallsAcc = new Map();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      sseBuf += decoder.decode(value, { stream: true });

      const lines = sseBuf.split('\n');
      sseBuf = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;

        let parsed;
        try {
          parsed = JSON.parse(payload);
        } catch {
          continue;
        }

        const delta = parsed?.choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.content) {
          roundText += delta.content;
          fullAssistantText += delta.content;
          splitter.push(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCallsAcc.has(idx)) {
              toolCallsAcc.set(idx, {
                id: tc.id || `call_${idx}_${Date.now()}`,
                name: tc.function?.name || '',
                arguments: ''
              });
            }
            const cur = toolCallsAcc.get(idx);
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) {
              if (!cur.name) cur.name = tc.function.name;
              else if (!cur.name.endsWith(tc.function.name)) cur.name += tc.function.name;
            }
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
          }
        }
      }
    }

    const toolCalls = Array.from(toolCallsAcc.values()).filter((tc) => tc.name);
    if (toolCalls.length === 0) {
      break;
    }

    splitter.onEmotion?.('thinking', VALID_EMOTIONS.thinking);

    workingMessages.push({
      role: 'assistant',
      content: roundText || '',
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: {
          name: tc.name,
          arguments: tc.arguments || '{}'
        }
      }))
    });

    for (const tc of toolCalls) {
      const handler = toolRegistry.get(tc.name);
      let parsedArgs = {};
      try {
        parsedArgs = tc.arguments ? JSON.parse(tc.arguments) : {};
      } catch {
        parsedArgs = {};
      }

      let toolOutput = '';
      if (!handler) {
        toolOutput = `Không tìm thấy công cụ MCP: ${tc.name}`;
      } else {
        try {
          toolOutput = String(await handler.execute(parsedArgs));
        } catch (err) {
          onToolActivity?.({ phase: 'error', tool: handler.originalName, error: err.message });
          toolOutput = `Lỗi thực thi MCP (${handler.originalName}): ${err.message}`;
        }
      }

      workingMessages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: toolOutput
      });
    }
  }

  splitter.flush();
  return fullAssistantText.replace(/\[[a-z_]+\]/gi, '').trim();
}

export async function streamClaudeWithMcp({
  userText,
  conversationHistory = [],
  esp32Bridge = null,
  onEmotion,
  onSentence,
  onToolActivity,
  abortSignal
}) {
  const cfg = loadConfig();
  const resolved = resolveProviderAndKey(cfg);

  const maxMessages = Math.max(2, (cfg.maxHistoryTurns || 12) * 2);
  const trimmedHistory = conversationHistory.slice(-maxMessages);
  const historyWithUser = [...trimmedHistory, { role: 'user', content: userText }];

  const toolRegistry = collectAllToolsForTurn(esp32Bridge, onToolActivity);
  const systemPrompt = buildFullSystemPrompt(cfg);

  const createSplitter = () => {
    let detectedEmotion = false;
    return new StreamingSentenceSplitter({
      onEmotion: (emotion, emoji) => {
        detectedEmotion = true;
        onEmotion?.(emotion, emoji);
      },
      onSentence: (sentence) => {
        if (!detectedEmotion) {
          detectedEmotion = true;
          onEmotion?.('happy', VALID_EMOTIONS.happy);
        }
        onSentence?.(sentence);
      }
    });
  };

  let cleanReply = '';
  try {
    const splitter = createSplitter();
    if (resolved.mode === 'gemini_native') {
      cleanReply = await runGeminiNativeTurn({
        resolved,
        cfg,
        systemPrompt,
        historyMessages: historyWithUser,
        toolRegistry,
        splitter,
        onToolActivity,
        abortSignal
      });
    } else if (resolved.mode === 'anthropic') {
      cleanReply = await runAnthropicTurn({
        resolved,
        cfg,
        systemPrompt,
        historyMessages: historyWithUser,
        toolRegistry,
        splitter,
        onToolActivity,
        abortSignal
      });
    } else {
      cleanReply = await runOpenAiCompatibleTurn({
        resolved,
        cfg,
        systemPrompt,
        historyMessages: historyWithUser,
        toolRegistry,
        splitter,
        onToolActivity,
        abortSignal
      });
    }
  } catch (err) {
    if (!resolved.isFree && cfg.autoFallbackToFree !== false && !abortSignal?.aborted) {
      console.warn(`[AI] ${resolved.label} gặp lỗi (${err.message}), tự động chuyển sang AI Miễn Phí dự phòng!`);
      const fallbackResolved = resolveProviderAndKey({ ...cfg, llmProvider: 'free' });
      const fallbackSplitter = createSplitter();
      cleanReply = await runOpenAiCompatibleTurn({
        resolved: fallbackResolved,
        cfg,
        systemPrompt,
        historyMessages: historyWithUser,
        toolRegistry,
        splitter: fallbackSplitter,
        onToolActivity,
        abortSignal
      });
    } else {
      throw err;
    }
  }

  const updatedHistory = cleanReply
    ? [...historyWithUser, { role: 'assistant', content: cleanReply }].slice(-maxMessages)
    : trimmedHistory;

  return { replyText: cleanReply, updatedHistory, providerLabel: resolved.label };
}

export async function explainImageWithClaude(jpegBuffer, question = 'Mô tả bức ảnh này bằng tiếng Việt ngắn gọn.') {
  const cfg = loadConfig();
  const resolved = resolveProviderAndKey(cfg);
  const base64Image = jpegBuffer.toString('base64');

  if (resolved.mode === 'gemini_native') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${resolved.model}:generateContent?key=${encodeURIComponent(resolved.apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/jpeg', data: base64Image } },
              { text: question }
            ]
          }
        ]
      })
    });
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join(' ') || 'Không nhận diện được ảnh.';
  }

  if (resolved.mode === 'anthropic') {
    const client = new Anthropic({ apiKey: resolved.apiKey, baseURL: resolved.baseUrl });
    const msg = await client.messages.create({
      model: resolved.model,
      max_tokens: 400,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64Image } },
            { type: 'text', text: question }
          ]
        }
      ]
    });
    return msg.content?.find((b) => b.type === 'text')?.text || 'Không nhận diện được nội dung ảnh.';
  }

  const headers = { 'Content-Type': 'application/json' };
  if (resolved.apiKey) headers.Authorization = `Bearer ${resolved.apiKey}`;
  const res = await fetch(resolved.completionsUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: resolved.model,
      max_tokens: 400,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64Image}` } },
            { type: 'text', text: question }
          ]
        }
      ]
    })
  });
  const data = await res.json();
  return data?.choices?.[0]?.message?.content || 'Không nhận diện được nội dung ảnh.';
}
