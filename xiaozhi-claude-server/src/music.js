// Phát nhạc: tìm bài trên Deezer (miễn phí, không cần key) và lấy bản nghe thử 30 giây (MP3).
let pending = null;

export function takePendingMusic() {
  const p = pending;
  pending = null;
  return p;
}

export async function findTrack(query) {
  const q = String(query || '').trim();
  if (!q) throw new Error('Thiếu tên bài hát hoặc ca sĩ');
  const res = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=10`, {
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) throw new Error(`Deezer lỗi ${res.status}`);
  const data = await res.json();
  const track = (data.data || []).find((t) => t.preview);
  if (!track) throw new Error('Không tìm thấy bài hát phù hợp');
  return { title: track.title, artist: track.artist?.name || '', previewUrl: track.preview };
}

export async function fetchPreviewMp3(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Tải nhạc lỗi ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export const musicTool = {
  claudeName: 'builtin__play_music',
  originalName: 'play_music',
  source: 'builtin',
  description:
    'Phát nhạc qua loa của thiết bị khi người dùng yêu cầu nghe/bật/phát nhạc, bài hát hoặc một ca sĩ. Chỉ phát được bản nghe thử khoảng 30 giây. Sau khi gọi, hãy nói ngắn gọn bạn sẽ phát bài nào.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Tên bài hát và/hoặc ca sĩ, ví dụ "Sơn Tùng M-TP Lạc Trôi"' }
    },
    required: ['query']
  },
  execute: async ({ query }) => {
    const track = await findTrack(query);
    pending = track;
    return JSON.stringify({
      ok: true,
      willPlay: `${track.title} - ${track.artist}`,
      note: 'Bản nghe thử ~30 giây, sẽ phát ngay sau khi bạn nói xong.'
    });
  }
};
