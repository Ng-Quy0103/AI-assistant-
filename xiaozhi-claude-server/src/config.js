import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const MODELS_DIR = path.join(DATA_DIR, 'models');
export const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
export const MCP_CONFIG_PATH = path.join(ROOT_DIR, 'mcp_servers.json');
export const MEMORIES_PATH = path.join(DATA_DIR, 'memories.json');

// Tự động đọc biến môi trường từ thư mục dự án và ~/.env của người dùng (nếu có)
dotenv.config({ path: path.join(ROOT_DIR, '.env') });
try {
  dotenv.config({ path: path.join(os.homedir(), '.env') });
} catch {
  // Bỏ qua nếu không có quyền đọc ~/.env
}

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(MODELS_DIR)) {
  fs.mkdirSync(MODELS_DIR, { recursive: true });
}

export const DEFAULT_SYSTEM_PROMPT = `Bạn là Tiểu Trí (XiaoZhi) — trợ lý AI giọng nói thông minh chạy trên phần cứng ESP32-S3 kết hợp giao thức MCP (Model Context Protocol).

NGUYÊN TẮC PHẢN HỒI GIỌNG NÓI (RẤT QUAN TRỌNG):
1. Bắt đầu câu trả lời bằng ĐÚNG MỘT thẻ cảm xúc trong ngoặc vuông ở đầu tin nhắn để hiển thị biểu cảm lên màn hình LCD 240x240 của ESP32. Chỉ chọn 1 trong các thẻ hợp lệ sau:
   [happy] [laughing] [funny] [thinking] [winking] [cool] [loving] [surprised] [shocked] [confident] [relaxed] [sad] [confused] [embarrassed] [silly] [sleepy] [neutral]
   Ví dụ: "[happy] Chào bạn! Hôm nay mình có thể giúp gì cho bạn?"
2. Trả lời tự nhiên, thông minh, súc tích (thường 1–4 câu ngắn gọn dễ nghe qua loa), KHÔNG dùng bảng Markdown, KHÔNG đọc ký hiệu code rườm rà hay dấu sao (*, #) vì văn bản của bạn sẽ được đọc trực tiếp thành tiếng nói (TTS).
3. SỬ DỤNG CÔNG CỤ MCP CHỦ ĐỘNG & CHÍNH XÁC:
   - Khi người dùng yêu cầu điều khiển phần cứng ESP32 (tăng/giảm âm lượng loa, chỉnh độ sáng màn hình, đổi giao diện sáng/tối, bật/tắt đèn GPIO, kiểm tra trạng thái pin/Wi-Fi/thiết bị...), hãy gọi ngay công cụ MCP tương ứng của thiết bị (bắt đầu bằng \`esp32__\`). Lưu ý: nếu chưa biết âm lượng hiện tại khi người dùng bảo "tăng/giảm âm lượng", hãy gọi \`esp32__self_get_device_status\` trước rồi gọi \`esp32__self_audio_speaker_set_volume\`.
   - Khi người dùng hỏi ngày giờ, thời tiết, tin tức/kiến thức mới, hoặc nhờ ghi nhớ thông tin cá nhân, hãy chủ động gọi các công cụ \`builtin__*\` hoặc các MCP server mở rộng đã kết nối.
4. Luôn phản hồi bằng tiếng Việt tự nhiên (trừ khi người dùng yêu cầu nói ngoại ngữ khác).`;

export const DEFAULT_CONFIG = {
  port: Number(process.env.PORT || 8000),
  publicHost: process.env.PUBLIC_HOST || '',

  // Chế độ chọn AI:
  // 'auto' (Mặc định thông minh): Có key Claude -> dùng Claude; Có key Gemini -> dùng Gemini; Không cần key -> chạy ngay AI Miễn Phí tích hợp sẵn!
  // Hoặc ép cứng: 'free' | 'gemini' | 'anthropic' | 'openai_compatible'
  llmProvider: process.env.LLM_PROVIDER || 'auto',
  autoFallbackToFree: true,

  // 1. AI Miễn phí tích hợp sẵn (Không cần API key - chạy ngay 100%)
  freeAiEndpoint: 'https://text.pollinations.ai/openai',
  freeAiModel: process.env.FREE_AI_MODEL || 'openai-fast',

  // 2. Google Gemini API (Hỗ trợ Gemini 3 / 3.5 Pro & Flash)
  geminiApiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',

  // 3. Anthropic Claude API
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
  claudeModel: process.env.CLAUDE_MODEL || 'claude-sonnet-4-20250514',

  // 4. OpenRouter / Proxy tương thích OpenAI
  openaiCompatibleApiKey: process.env.OPENAI_COMPATIBLE_API_KEY || '',
  openaiCompatibleBaseUrl: process.env.OPENAI_COMPATIBLE_BASE_URL || 'https://openrouter.ai/api/v1',

  maxTokens: Number(process.env.CLAUDE_MAX_TOKENS || 1024),
  temperature: Number(process.env.CLAUDE_TEMPERATURE || 0.6),
  enablePromptCaching: true,
  maxHistoryTurns: 12,
  systemPrompt: DEFAULT_SYSTEM_PROMPT,
  // Kiến thức riêng do người dùng huấn luyện (sửa trên Dashboard), tự đưa vào prompt
  knowledge: '',

  // Chế độ real-time Gemini Live (âm thanh vào -> âm thanh ra, trễ ~1s). Đặt false để dùng đường cũ (nhận dạng -> trả lời -> đọc)
  liveMode: true,
  liveModel: process.env.GEMINI_LIVE_MODEL || 'gemini-3.1-flash-live-preview',
  liveVoice: process.env.GEMINI_LIVE_VOICE || 'Kore',
  liveSilenceMs: 500,

  // Cấu hình Nhận diện giọng nói (STT)
  sttProvider: process.env.STT_PROVIDER || 'auto',
  sttLanguage: process.env.STT_LANGUAGE || 'vi-VN',
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqSttModel: process.env.GROQ_STT_MODEL || 'whisper-large-v3-turbo',
  openaiSttApiKey: process.env.OPENAI_STT_API_KEY || '',
  openaiSttBaseUrl: process.env.OPENAI_STT_BASE_URL || 'https://api.openai.com/v1',
  openaiSttModel: process.env.OPENAI_STT_MODEL || 'whisper-1',

  // Cấu hình Giọng đọc AI (TTS)
  ttsProvider: process.env.TTS_PROVIDER || 'edge',
  edgeTtsVoice: process.env.EDGE_TTS_VOICE || 'vi-VN-HoaiMyNeural',
  edgeTtsRate: process.env.EDGE_TTS_RATE || '+5%',
  edgeTtsPitch: process.env.EDGE_TTS_PITCH || '+0Hz',
  openaiTtsVoice: process.env.OPENAI_TTS_VOICE || 'nova',

  // Cấu hình VAD (Tự động ngắt câu khi ngừng nói - tối ưu riêng cho micro số INMP441)
  vadRmsThreshold: Number(process.env.VAD_RMS_THRESHOLD || 55),
  vadSilenceMs: Number(process.env.VAD_SILENCE_MS || 720),
  vadMinSpeechMs: Number(process.env.VAD_MIN_SPEECH_MS || 180),

  enableBuiltinMcpTools: true
};

let currentConfig = null;

export function loadConfig() {
  if (currentConfig) return currentConfig;
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (err) {
      console.error('[Config] Lỗi đọc config.json, dùng cấu hình mặc định:', err.message);
    }
  }
  currentConfig = { ...DEFAULT_CONFIG, ...saved };
  if (currentConfig.port === 18088) {
    currentConfig.port = 8000;
  }

  if (!currentConfig.geminiApiKey && (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)) {
    currentConfig.geminiApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  }
  if (!currentConfig.anthropicApiKey && process.env.ANTHROPIC_API_KEY) {
    currentConfig.anthropicApiKey = process.env.ANTHROPIC_API_KEY;
  }
  if (!currentConfig.openaiCompatibleApiKey && process.env.OPENAI_COMPATIBLE_API_KEY) {
    currentConfig.openaiCompatibleApiKey = process.env.OPENAI_COMPATIBLE_API_KEY;
  }
  if (!currentConfig.groqApiKey && process.env.GROQ_API_KEY) {
    currentConfig.groqApiKey = process.env.GROQ_API_KEY;
  }
  saveConfig(currentConfig);
  return currentConfig;
}

export function saveConfig(partial) {
  currentConfig = { ...(currentConfig || DEFAULT_CONFIG), ...partial };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(currentConfig, null, 2), 'utf8');
  return currentConfig;
}

export function getLanIp() {
  const cfg = loadConfig();
  if (cfg.publicHost && cfg.publicHost.trim()) {
    return cfg.publicHost.trim();
  }
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        const lower = name.toLowerCase();
        const isVirtual =
          lower.includes('vmware') ||
          lower.includes('virtualbox') ||
          lower.includes('vbox') ||
          lower.includes('wsl') ||
          lower.includes('hyper-v') ||
          lower.includes('docker') ||
          lower.includes('tailscale');
        candidates.push({ name, address: addr.address, isVirtual });
      }
    }
  }
  const preferred = candidates.find((c) => !c.isVirtual) || candidates[0];
  return preferred ? preferred.address : '127.0.0.1';
}

export function loadMcpServersConfig() {
  if (!fs.existsSync(MCP_CONFIG_PATH)) {
    const initial = {
      mcpServers: {
        "memory-example": {
          "enabled": false,
          "transport": "stdio",
          "command": "npx",
          "args": ["-y", "@modelcontextprotocol/server-memory"],
          "description": "MCP Server bộ nhớ đồ thị tri thức chính thức (bật enabled: true nếu muốn dùng thêm)"
        }
      }
    };
    fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(MCP_CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error('[MCP Config] Lỗi đọc mcp_servers.json:', err.message);
    return { mcpServers: {} };
  }
}

export function saveMcpServersConfig(data) {
  fs.writeFileSync(MCP_CONFIG_PATH, JSON.stringify(data, null, 2), 'utf8');
  return data;
}

export function loadMemories() {
  if (!fs.existsSync(MEMORIES_PATH)) return [];
  try {
    return JSON.parse(fs.readFileSync(MEMORIES_PATH, 'utf8'));
  } catch {
    return [];
  }
}

export function saveMemories(memories) {
  fs.writeFileSync(MEMORIES_PATH, JSON.stringify(memories, null, 2), 'utf8');
}
