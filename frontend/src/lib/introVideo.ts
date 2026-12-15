// The landing page's intro video. Paste the YouTube link into INTRO_VIDEO.url to show the section;
// while it is null (or not a YouTube video link) the section is not rendered at all.
export const INTRO_VIDEO: { url: string | null; poster: string; title: string; length: string } = {
  url: 'https://youtu.be/G_V6bS7M0Cs',
  poster: '/intro/poster.jpg',
  title: 'Cyphward in 50 seconds',
  length: '0:50',
};

const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'www.youtube-nocookie.com', 'youtube-nocookie.com']);

/** The 11-character video id from a YouTube link (watch, youtu.be, embed, shorts, live) or a bare id; null otherwise. */
export function youtubeId(input: string | null | undefined): string | null {
  const raw = (input ?? '').trim();
  if (!raw) return null;
  if (ID.test(raw)) return raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  let id: string | null = null;
  if (url.hostname === 'youtu.be') id = parts[0] ?? null;
  else if (parts[0] === 'watch') id = url.searchParams.get('v');
  else if (['embed', 'shorts', 'live'].includes(parts[0] ?? '')) id = parts[1] ?? null;
  return id && ID.test(id) ? id : null;
}

/** The player address, from YouTube's privacy-enhanced host; it is only requested after a click. */
export function introEmbedUrl(id: string): string {
  const params = new URLSearchParams({ autoplay: '1', rel: '0', playsinline: '1', modestbranding: '1' });
  return `https://www.youtube-nocookie.com/embed/${id}?${params}`;
}

export function introVideoId(config: { url: string | null } = INTRO_VIDEO): string | null {
  return youtubeId(config.url);
}
