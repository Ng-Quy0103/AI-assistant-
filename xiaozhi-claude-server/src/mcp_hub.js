import { musicTool } from './music.js';
import { webSearchTool, readWebpageTool } from './web_tools.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  loadConfig,
  loadMcpServersConfig,
  loadMemories,
  saveMemories,
  getLanIp
} from './config.js';

/**
 * Chuẩn hóa tên công cụ cho Claude API (chỉ cho phép ^[a-zA-Z0-9_-]{1,64}$)
 */
export function sanitizeClaudeToolName(prefix, rawName) {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_');
  const cleanName = rawName.replace(/[^a-zA-Z0-9_-]/g, '_');
  const combined = `${cleanPrefix}__${cleanName}`;
  return combined.slice(0, 64);
}

/**
 * Chuẩn hóa JSON Schema đầu vào cho Claude API (bắt buộc type: "object")
 */
function normalizeInputSchema(schema) {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const copy = { ...schema };
  if (copy.type !== 'object') {
    copy.type = 'object';
  }
  if (!copy.properties || typeof copy.properties !== 'object') {
    copy.properties = {};
  }
  return copy;
}

/**
 * Chuyển kết quả trả về từ MCP thành chuỗi văn bản rõ ràng cho Claude
 */
function formatMcpResultContent(result) {
  if (result == null) return 'OK';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    const parts = result.content.map((item) => {
      if (item.type === 'text') return item.text;
      return JSON.stringify(item);
    });
    return parts.join('\n');
  }
  return JSON.stringify(result);
}

// ============================================================================
// 1. BỘ CÔNG CỤ MCP TÍCH HỢP SẴN (BUILT-IN SMART TOOLS)
// ============================================================================

const WEATHER_CODE_VI = {
  0: 'Trời quang đãng',
  1: 'Ít mây',
  2: 'Có mây rải rác',
  3: 'Nhiều mây u ám',
  45: 'Có sương mù',
  48: 'Sương mù dày',
  51: 'Mưa phùn nhẹ',
  53: 'Mưa phùn vừa',
  55: 'Mưa phùn dày',
  61: 'Mưa nhỏ',
  63: 'Mưa vừa',
  65: 'Mưa to',
  71: 'Tuyết rơi nhẹ',
  80: 'Mưa rào nhẹ',
  81: 'Mưa rào vừa',
  82: 'Mưa rào lớn',
  95: 'Có dông',
  96: 'Dông kèm mưa đá nhẹ',
  99: 'Dông kèm mưa đá mạnh'
};

export function getBuiltinToolsDefinitions() {
  // Công cụ mới (tìm web thật + đọc trang) được ưu tiên, bỏ bản web_search cũ trùng tên
  return [musicTool, webSearchTool, readWebpageTool, ...legacyBuiltinTools()].filter(
    (t, i, arr) => arr.findIndex((x) => x.claudeName === t.claudeName) === i
  );
}

function legacyBuiltinTools() {
  return [
    {
      claudeName: 'builtin__get_current_datetime',
      originalName: 'get_current_datetime',
      source: 'builtin',
      description:
        'Lấy ngày, giờ, thứ trong tuần hiện tại theo múi giờ Việt Nam (Asia/Ho_Chi_Minh) hoặc múi giờ bất kỳ.',
      input_schema: {
        type: 'object',
        properties: {
          timezone: {
            type: 'string',
            description: 'Múi giờ IANA, mặc định là Asia/Ho_Chi_Minh'
          }
        }
      },
      execute: async ({ timezone = 'Asia/Ho_Chi_Minh' } = {}) => {
        const now = new Date();
        const formatted = new Intl.DateTimeFormat('vi-VN', {
          timeZone: timezone,
          weekday: 'long',
          year: 'numeric',
          month: 'long',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false
        }).format(now);
        return JSON.stringify({
          timezone,
          formatted,
          iso: now.toISOString(),
          unixMs: now.getTime()
        });
      }
    },
    {
      claudeName: 'builtin__get_weather',
      originalName: 'get_weather',
      source: 'builtin',
      description:
        'Tra cứu thời tiết hiện tại và dự báo 3 ngày tới của bất kỳ tỉnh/thành phố nào tại Việt Nam hoặc thế giới (ví dụ: Hà Nội, TP Hồ Chí Minh, Đà Nẵng, Cần Thơ...).',
      input_schema: {
        type: 'object',
        properties: {
          city: {
            type: 'string',
            description: 'Tên thành phố hoặc tỉnh cần xem thời tiết (ví dụ: Hanoi, Ho Chi Minh, Da Nang)'
          }
        },
        required: ['city']
      },
      execute: async ({ city }) => {
        const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=vi&format=json`;
        const geoRes = await fetch(geoUrl);
        const geoData = await geoRes.json();
        const loc = geoData?.results?.[0];
        if (!loc) {
          return `Không tìm thấy tọa độ địa lý cho địa điểm "${city}".`;
        }
        const wxUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3`;
        const wxRes = await fetch(wxUrl);
        const wxData = await wxRes.json();
        const cur = wxData.current || {};
        return JSON.stringify({
          location: `${loc.name}${loc.admin1 ? ', ' + loc.admin1 : ''}, ${loc.country || ''}`,
          current: {
            temperature_c: cur.temperature_2m,
            feels_like_c: cur.apparent_temperature,
            humidity_percent: cur.relative_humidity_2m,
            wind_kmh: cur.wind_speed_10m,
            condition: WEATHER_CODE_VI[cur.weather_code] || `Mã thời tiết ${cur.weather_code}`
          },
          daily_forecast: (wxData.daily?.time || []).map((date, idx) => ({
            date,
            min_c: wxData.daily.temperature_2m_min?.[idx],
            max_c: wxData.daily.temperature_2m_max?.[idx],
            rain_chance_percent: wxData.daily.precipitation_probability_max?.[idx],
            condition: WEATHER_CODE_VI[wxData.daily.weather_code?.[idx]] || ''
          }))
        });
      }
    },
    {
      claudeName: 'builtin__web_search',
      originalName: 'web_search',
      source: 'builtin',
      description:
        'Tìm kiếm thông tin thực tế, kiến thức mới, sự kiện, khái niệm trên Internet và Wikipedia (tiếng Việt & tiếng Anh).',
      input_schema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Từ khóa tìm kiếm ngắn gọn, rõ nghĩa'
          }
        },
        required: ['query']
      },
      execute: async ({ query }) => {
        const results = [];

        // 1. DuckDuckGo Instant Answer
        try {
          const ddgUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
          const ddgRes = await fetch(ddgUrl);
          if (ddgRes.ok) {
            const ddg = await ddgRes.json();
            if (ddg.AbstractText) {
              results.push({
                source: ddg.AbstractSource || 'DuckDuckGo',
                title: ddg.Heading || query,
                snippet: ddg.AbstractText,
                url: ddg.AbstractURL
              });
            }
            for (const topic of (ddg.RelatedTopics || []).slice(0, 3)) {
              if (topic?.Text) {
                results.push({
                  source: 'DuckDuckGo Related',
                  snippet: topic.Text,
                  url: topic.FirstURL
                });
              }
            }
          }
        } catch {
          // Tiếp tục tra Wikipedia
        }

        // 2. Wikipedia tiếng Việt & tiếng Anh
        for (const lang of ['vi', 'en']) {
          try {
            const wikiUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json&srlimit=3`;
            const wikiRes = await fetch(wikiUrl, {
              headers: { 'User-Agent': 'XiaoZhiClaudeMCP/1.0' }
            });
            if (wikiRes.ok) {
              const wikiData = await wikiRes.json();
              for (const item of wikiData?.query?.search || []) {
                const cleanSnippet = (item.snippet || '').replace(/<[^>]+>/g, '');
                results.push({
                  source: `Wikipedia (${lang})`,
                  title: item.title,
                  snippet: cleanSnippet
                });
              }
            }
            if (results.length >= 4) break;
          } catch {
            // Bỏ qua nếu lỗi mạng
          }
        }

        if (results.length === 0) {
          return `Không tìm thấy kết quả trực tiếp cho "${query}". Hãy trả lời dựa trên kiến thức sẵn có của bạn.`;
        }
        return JSON.stringify(results.slice(0, 6));
      }
    },
    {
      claudeName: 'builtin__save_memory',
      originalName: 'save_memory',
      source: 'builtin',
      description:
        'Lưu ghi nhớ dài hạn về người dùng (tên, sở thích, thói quen, ghi chú quan trọng, công việc cần nhớ) để dùng cho các cuộc trò chuyện sau.',
      input_schema: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: 'Nội dung cần ghi nhớ ngắn gọn, rõ ràng'
          }
        },
        required: ['content']
      },
      execute: async ({ content }) => {
        const memories = loadMemories();
        const item = {
          id: Date.now().toString(36),
          content: String(content).trim(),
          createdAt: new Date().toISOString()
        };
        memories.push(item);
        saveMemories(memories.slice(-100));
        return JSON.stringify({ saved: true, item, totalMemories: memories.length });
      }
    },
    {
      claudeName: 'builtin__recall_memories',
      originalName: 'recall_memories',
      source: 'builtin',
      description: 'Đọc lại toàn bộ các ghi nhớ dài hạn đã lưu về người dùng.',
      input_schema: {
        type: 'object',
        properties: {}
      },
      execute: async () => {
        const memories = loadMemories();
        return JSON.stringify({ count: memories.length, memories });
      }
    }
  ];
}

// ============================================================================
// 2. QUẢN LÝ CÁC EXTERNAL MCP SERVERS (CHUẨN ANTHROPIC MCP SDK)
// ============================================================================

class ExternalMcpManager {
  constructor() {
    this.clients = new Map(); // serverName -> { client, transport, tools, status, error }
  }

  async reloadAll() {
    await this.disconnectAll();
    const mcpCfg = loadMcpServersConfig();
    const servers = mcpCfg?.mcpServers || {};

    for (const [serverName, def] of Object.entries(servers)) {
      if (def.enabled === false) {
        this.clients.set(serverName, {
          client: null,
          transport: null,
          tools: [],
          status: 'disabled',
          description: def.description || '',
          error: null
        });
        continue;
      }
      await this.connectServer(serverName, def);
    }
  }

  async connectServer(serverName, def) {
    try {
      let transport;
      const transportType = def.transport || (def.url ? 'sse' : 'stdio');

      if (transportType === 'stdio') {
        const env = { ...process.env, ...(def.env || {}) };
        // Đảm bảo thư mục chứa node/npx hiện tại có trong PATH trên Windows
        const nodeDir = process.execPath ? process.execPath.replace(/[\\/][^\\/]+$/, '') : '';
        if (nodeDir && !(env.PATH || '').includes(nodeDir)) {
          env.PATH = `${nodeDir};${env.PATH || ''}`;
        }
        transport = new StdioClientTransport({
          command: def.command,
          args: Array.isArray(def.args) ? def.args : [],
          env
        });
      } else if (transportType === 'http' || transportType === 'streamableHttp') {
        transport = new StreamableHTTPClientTransport(new URL(def.url));
      } else {
        transport = new SSEClientTransport(new URL(def.url));
      }

      const client = new Client(
        { name: 'xiaozhi-claude-mcp-host', version: '1.0.0' },
        { capabilities: {} }
      );

      await client.connect(transport);
      const listResp = await client.listTools();
      const rawTools = listResp?.tools || [];

      const tools = rawTools.map((t) => ({
        claudeName: sanitizeClaudeToolName(`mcp_${serverName}`, t.name),
        originalName: t.name,
        source: `mcp:${serverName}`,
        serverName,
        description: `[MCP ${serverName}] ${t.description || t.name}`,
        input_schema: normalizeInputSchema(t.inputSchema)
      }));

      this.clients.set(serverName, {
        client,
        transport,
        tools,
        status: 'connected',
        description: def.description || '',
        error: null
      });
      console.log(`[MCP Hub] Đã kết nối External MCP "${serverName}" (${tools.length} công cụ)`);
    } catch (err) {
      console.error(`[MCP Hub] Không thể kết nối External MCP "${serverName}":`, err.message);
      this.clients.set(serverName, {
        client: null,
        transport: null,
        tools: [],
        status: 'error',
        description: def.description || '',
        error: err.message
      });
    }
  }

  async disconnectAll() {
    for (const [, entry] of this.clients.entries()) {
      try {
        if (entry.client) await entry.client.close();
      } catch {
        // Bỏ qua lỗi khi đóng
      }
    }
    this.clients.clear();
  }

  getAllTools() {
    const out = [];
    for (const [serverName, entry] of this.clients.entries()) {
      if (entry.status !== 'connected') continue;
      for (const tool of entry.tools) {
        out.push({
          ...tool,
          execute: async (args) => {
            const res = await entry.client.callTool({
              name: tool.originalName,
              arguments: args || {}
            });
            return formatMcpResultContent(res);
          }
        });
      }
    }
    return out;
  }

  getStatusSummary() {
    const list = [];
    for (const [name, entry] of this.clients.entries()) {
      list.push({
        name,
        status: entry.status,
        description: entry.description,
        error: entry.error,
        toolCount: entry.tools.length,
        tools: entry.tools.map((t) => ({
          name: t.originalName,
          claudeName: t.claudeName,
          description: t.description
        }))
      });
    }
    return list;
  }
}

export const externalMcpManager = new ExternalMcpManager();

// ============================================================================
// 3. CẦU NỐI MCP TRỰC TIẾP XUỐNG PHẦN CỨNG ESP32 (JSON-RPC 2.0 OVER WEBSOCKET)
// ============================================================================

export class Esp32DeviceMcpBridge {
  /**
   * @param {(payloadObj: object) => void} sendMcpPayloadFn Hàm gửi gói {session_id, type:"mcp", payload} xuống ESP32
   */
  constructor(sendMcpPayloadFn) {
    this.sendMcpPayload = sendMcpPayloadFn;
    this.nextRpcId = 1; // Lưu ý: mcp_server.cc trên ESP32 yêu cầu id kiểu số nguyên (cJSON_IsNumber)!
    this.pendingRequests = new Map(); // id (int) -> { resolve, reject, timer }
    this.deviceInfo = null;
    this.tools = [];
    this.ready = false;
  }

  /**
   * Gửi yêu cầu JSON-RPC 2.0 xuống ESP32 và chờ phản hồi
   */
  sendRpcRequest(method, params = {}, timeoutMs = 8000) {
    const id = this.nextRpcId++;
    if (this.nextRpcId > 1000000) this.nextRpcId = 1;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Thiết bị ESP32 không phản hồi lệnh MCP "${method}" sau ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });

      this.sendMcpPayload({
        jsonrpc: '2.0',
        id,
        method,
        params
      });
    });
  }

  /**
   * Xử lý gói payload MCP từ ESP32 gửi lên
   */
  handleIncomingPayload(payload) {
    if (!payload || typeof payload !== 'object') return;

    // Phản hồi cho một request trước đó
    if (typeof payload.id === 'number' && this.pendingRequests.has(payload.id)) {
      const pending = this.pendingRequests.get(payload.id);
      clearTimeout(pending.timer);
      this.pendingRequests.delete(payload.id);

      if (payload.error) {
        pending.reject(new Error(payload.error.message || JSON.stringify(payload.error)));
      } else {
        pending.resolve(payload.result);
      }
      return;
    }

    // Thông báo chủ động từ thiết bị (notifications/*)
    if (payload.method) {
      console.log(`[ESP32 MCP Notification] ${payload.method}:`, JSON.stringify(payload.params || {}));
    }
  }

  /**
   * Khởi tạo phiên MCP với ESP32 và tự động quét toàn bộ công cụ phần cứng trên mạch
   */
  async initializeAndDiscoverTools() {
    try {
      const cfg = loadConfig();
      const visionUrl = `http://${getLanIp()}:${cfg.port}/xiaozhi/vision/explain`;

      const initResult = await this.sendRpcRequest('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {
          vision: {
            url: visionUrl,
            token: 'xiaozhi-claude-vision'
          }
        },
        clientInfo: {
          name: 'xiaozhi-claude-mcp-server',
          version: '1.0.0'
        }
      });

      this.deviceInfo = initResult?.serverInfo || null;

      // Phân trang lấy toàn bộ danh sách công cụ từ ESP32 (mcp_server.cc hỗ trợ nextCursor)
      const discovered = [];
      let cursor = '';
      for (let page = 0; page < 10; page++) {
        const listResult = await this.sendRpcRequest('tools/list', { cursor });
        const pageTools = listResult?.tools || [];
        discovered.push(...pageTools);
        if (listResult?.nextCursor) {
          cursor = listResult.nextCursor;
        } else {
          break;
        }
      }

      this.tools = discovered.map((t) => ({
        claudeName: sanitizeClaudeToolName('esp32', t.name),
        originalName: t.name,
        source: 'esp32_hardware',
        description: `[Phần cứng ESP32 - ${t.name}] ${t.description || ''}`.trim(),
        input_schema: normalizeInputSchema(t.inputSchema)
      }));

      this.ready = true;
      console.log(
        `[ESP32 MCP] Đã khám phá ${this.tools.length} công cụ phần cứng từ mạch ${this.deviceInfo?.name || 'ESP32'}:`,
        this.tools.map((t) => t.originalName).join(', ')
      );
      return this.tools;
    } catch (err) {
      console.warn('[ESP32 MCP] Lỗi khởi tạo MCP với thiết bị:', err.message);
      return [];
    }
  }

  /**
   * Lấy danh sách công cụ phần cứng ESP32 kèm hàm thực thi cho Claude
   */
  getExecutableTools(onToolActivity = null) {
    return this.tools.map((tool) => ({
      ...tool,
      execute: async (args) => {
        if (onToolActivity) {
          onToolActivity({ phase: 'start', tool: tool.originalName, args });
        }
        const result = await this.sendRpcRequest('tools/call', {
          name: tool.originalName,
          arguments: args || {}
        });
        const formatted = formatMcpResultContent(result);
        if (onToolActivity) {
          onToolActivity({ phase: 'done', tool: tool.originalName, result: formatted });
        }
        return formatted;
      }
    }));
  }

  cleanup() {
    for (const [, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Kết nối WebSocket với ESP32 đã đóng'));
    }
    this.pendingRequests.clear();
  }
}

/**
 * Tập hợp toàn bộ công cụ MCP hiện có cho một lượt hỏi đáp của Claude
 * (Gồm: Phần cứng ESP32 + Built-in Smart Tools + External MCP Servers)
 */
export function collectAllToolsForTurn(esp32Bridge = null, onToolActivity = null) {
  const cfg = loadConfig();
  const registry = new Map();

  // 1. Công cụ phần cứng trực tiếp trên ESP32 (ưu tiên hàng đầu để tận dụng Prompt Cache)
  if (esp32Bridge) {
    for (const t of esp32Bridge.getExecutableTools(onToolActivity)) {
      registry.set(t.claudeName, t);
    }
  }

  // 2. Công cụ thông minh tích hợp sẵn
  if (cfg.enableBuiltinMcpTools !== false) {
    for (const t of getBuiltinToolsDefinitions()) {
      const wrapped = {
        ...t,
        execute: async (args) => {
          if (onToolActivity) onToolActivity({ phase: 'start', tool: t.originalName, args });
          const out = await t.execute(args || {});
          if (onToolActivity) onToolActivity({ phase: 'done', tool: t.originalName, result: out });
          return out;
        }
      };
      registry.set(t.claudeName, wrapped);
    }
  }

  // 3. Công cụ từ các External MCP Servers (mcp_servers.json)
  for (const t of externalMcpManager.getAllTools()) {
    const wrapped = {
      ...t,
      execute: async (args) => {
        if (onToolActivity) onToolActivity({ phase: 'start', tool: `${t.serverName}.${t.originalName}`, args });
        const out = await t.execute(args || {});
        if (onToolActivity) onToolActivity({ phase: 'done', tool: `${t.serverName}.${t.originalName}`, result: out });
        return out;
      }
    };
    registry.set(t.claudeName, wrapped);
  }

  return registry;
}
