// Quản lý danh sách model Gemini: ưu tiên model nhanh, nhớ model đang lỗi/hết quota để bỏ qua, giới hạn thời gian chờ.
const badUntil = new Map(); // model -> thời điểm được thử lại

// Dòng flash-lite trả lời ~0.5-1s và ổn định. KHÔNG đưa gemini-flash-latest vào (từng treo 60s+).
const FAST_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
  'gemini-3-flash-preview'
];

export function geminiModelOrder(preferred) {
  const now = Date.now();
  const all = Array.from(new Set([preferred, ...FAST_MODELS].filter(Boolean)));
  const ok = all.filter((m) => (badUntil.get(m) || 0) <= now);
  return ok.length > 0 ? ok : all; // nếu tất cả đang "lỗi" thì vẫn thử lại hết
}

export function markGeminiModelBad(model, status) {
  // 429 hết quota: nghỉ 10 phút; 503 quá tải: 2 phút; 404: 1 giờ
  const ms = status === 429 ? 600000 : status === 404 ? 3600000 : 120000;
  badUntil.set(model, Date.now() + ms);
}

export function geminiGenerationExtras(model) {
  // Giảm "suy nghĩ" để trả lời nhanh bằng giọng nói (chỉ dòng lite hỗ trợ mức minimal)
  return /flash-lite/.test(model) ? { thinkingConfig: { thinkingLevel: 'minimal' } } : {};
}

export function timeoutSignal(ms, parent) {
  const t = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, t]) : t;
}
