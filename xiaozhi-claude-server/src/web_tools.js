// Công cụ web cho AI: tìm kiếm Internet (DuckDuckGo -> Bing) và đọc nội dung một trang web.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

function stripTags(html) {
  return decodeEntities(String(html || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function fetchText(url, timeoutMs = 7000) {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'vi,en;q=0.8' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function searchDuckDuckGo(query) {
  const html = await fetchText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}&kl=vn-vi`);
  const out = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
  let m;
  while ((m = re.exec(html)) && out.length < 6) {
    let url = decodeEntities(m[1]);
    const u = /uddg=([^&]+)/.exec(url);
    if (u) url = decodeURIComponent(u[1]);
    else if (url.startsWith('//')) url = 'https:' + url;
    out.push({ title: stripTags(m[2]), url, snippet: stripTags(m[3] || '') });
  }
  return out;
}

async function searchBing(query) {
  const html = await fetchText(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=vi&cc=vn`);
  const out = [];
  const blocks = html.split('<li class="b_algo"').slice(1);
  for (const b of blocks) {
    const a = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(b);
    if (!a) continue;
    const p = /<p[^>]*>([\s\S]*?)<\/p>/.exec(b);
    out.push({ title: stripTags(a[2]), url: decodeEntities(a[1]), snippet: stripTags(p?.[1] || '') });
    if (out.length >= 6) break;
  }
  return out;
}

export async function webSearch(query) {
  const errors = [];
  for (const engine of [searchDuckDuckGo, searchBing]) {
    try {
      const results = await engine(query);
      if (results.length > 0) return results;
    } catch (err) {
      errors.push(err.message);
    }
  }
  throw new Error('Không tìm kiếm được: ' + errors.join('; '));
}

export async function readWebpage(url, maxChars = 5000) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('Địa chỉ web không hợp lệ');
  }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Chỉ đọc được địa chỉ http/https');
  const html = await fetchText(u.href, 9000);
  const title = stripTags((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1] || '');
  const desc = decodeEntities((/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html) || [])[1] || '');
  const text = stripTags(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<(nav|footer|header)[\s\S]*?<\/\1>/gi, ' ')
  );
  return { title, description: desc, text: text.slice(0, maxChars) };
}

export const webSearchTool = {
  claudeName: 'builtin__web_search',
  originalName: 'web_search',
  source: 'builtin',
  description:
    'Tìm kiếm trên Internet như Google (tiêu đề, đoạn trích, đường dẫn các kết quả hàng đầu). Dùng cho công ty, tổ chức, người, sản phẩm, tin tức, giá cả, sự kiện, bất cứ thứ gì có trên mạng mà bạn không chắc. Nếu cần chi tiết hơn, gọi tiếp builtin__read_webpage với đường dẫn kết quả.',
  input_schema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Từ khóa tìm kiếm ngắn gọn, ví dụ "Letron Group"' } },
    required: ['query']
  },
  execute: async ({ query }) => {
    const results = await webSearch(String(query || '').trim());
    return JSON.stringify(results.slice(0, 5));
  }
};

export const readWebpageTool = {
  claudeName: 'builtin__read_webpage',
  originalName: 'read_webpage',
  source: 'builtin',
  description:
    'Đọc nội dung chữ của một trang web (ví dụ https://www.letrongroup.com/) để trả lời chính xác theo thông tin thật trên trang.',
  input_schema: {
    type: 'object',
    properties: { url: { type: 'string', description: 'Địa chỉ trang web đầy đủ, bắt đầu bằng http hoặc https' } },
    required: ['url']
  },
  execute: async ({ url }) => {
    const page = await readWebpage(String(url || '').trim());
    return JSON.stringify(page);
  }
};
