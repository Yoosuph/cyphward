// The landing page's intro video. Paste the YouTube link into INTRO_VIDEO.url to show the section;
// while it is null (or not a YouTube video link) the section is not rendered at all.
export const INTRO_VIDEO: { url: string | null; poster: string; title: string; length: string } = {
  url: 'https://youtu.be/ZAIV0UOrlDI',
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

export const PLAYER_ORIGIN = 'https://www.youtube-nocookie.com';

/**
 * The player address, from YouTube's privacy-enhanced host; it is only requested after a click. `enablejsapi`
 * and the page's `origin` make the player report its state to this page, so our poster can stay up until the
 * video is actually playing (without them the card shows blank while the player loads).
 */
export function introEmbedUrl(id: string, pageOrigin?: string | null): string {
  const params = new URLSearchParams({ autoplay: '1', rel: '0', playsinline: '1', enablejsapi: '1' });
  if (pageOrigin && /^https?:\/\/[^/\s]+$/.test(pageOrigin)) params.set('origin', pageOrigin);
  return `${PLAYER_ORIGIN}/embed/${id}?${params}`;
}

/** What the page asks the player for: send me your state (the message YouTube's own iframe API sends). */
export const PLAYER_LISTEN = JSON.stringify({ event: 'listening', id: 'intro', channel: 'widget' });

export type PlayerUpdate = { ready?: true; playerState?: number };

/**
 * One message from the player, read defensively: only from the privacy-enhanced player, only its JSON string
 * messages. `ready` once it has loaded; `playerState` is YouTube's (-1 unstarted, 0 ended, 1 playing, 2 paused,
 * 3 buffering, 5 cued). Anything else is null.
 */
export function playerMessage(origin: string, data: unknown): PlayerUpdate | null {
  if (origin !== PLAYER_ORIGIN || typeof data !== 'string') return null;
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object') return null;
  const { event, info } = msg as { event?: unknown; info?: unknown };
  if (typeof event !== 'string') return null;
  const out: PlayerUpdate = {};
  if (event === 'onReady' || event === 'initialDelivery') out.ready = true;
  if ((event === 'initialDelivery' || event === 'infoDelivery') && info && typeof info === 'object') {
    const state = (info as { playerState?: unknown }).playerState;
    if (typeof state === 'number' && Number.isInteger(state)) out.playerState = state;
  }
  return out;
}

/** How long a ready player that is not playing (autoplay blocked) waits behind our poster. */
export const READY_GRACE_MS = 2000;
/** The poster never stays up longer than this after the click, whatever the player says (or does not). */
export const COVER_MAX_MS = 10000;

/**
 * Whether our poster stays over the player: until the video plays; or, when the player is ready but not
 * playing or buffering (the browser blocked autoplay), long enough to lift it so YouTube's own play button
 * can be pressed; and never longer than COVER_MAX_MS.
 */
export function coverDecision(s: { ready: boolean; playerState: number | null; sinceReadyMs: number; sinceClickMs: number }): 'keep' | 'reveal' {
  if (s.playerState === 1) return 'reveal';
  if (s.sinceClickMs >= COVER_MAX_MS) return 'reveal';
  if (s.ready && s.playerState !== 3 && s.sinceReadyMs >= READY_GRACE_MS) return 'reveal';
  return 'keep';
}

export function introVideoId(config: { url: string | null } = INTRO_VIDEO): string | null {
  return youtubeId(config.url);
}
