import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Play } from 'lucide-react';
import { INTRO_VIDEO, PLAYER_LISTEN, PLAYER_ORIGIN, coverDecision, introEmbedUrl, introVideoId, playerMessage } from '../lib/introVideo';

/**
 * The landing page's intro video. Nothing from YouTube loads until the visitor presses play:
 * until then it is our own poster image. Renders nothing while no valid YouTube link is set.
 * After the click the player loads underneath our poster (with a spinner), which lifts once the player
 * reports that the video is playing: a loading player is blank (white, then black) for a few seconds.
 */
export default function IntroVideo() {
  const id = introVideoId();
  // poster: our button; loading: the player loads under our poster; shown: the player is visible
  const [phase, setPhase] = useState<'poster' | 'loading' | 'shown'>('poster');
  const playing = phase !== 'poster';
  const playerRef = useRef<HTMLIFrameElement>(null);
  // The play button disappears when the player mounts; keep keyboard focus on the player, not <body>.
  useEffect(() => {
    if (playing) playerRef.current?.focus();
  }, [playing]);
  // While loading: ask the player for its state until it answers, and lift the poster when coverDecision says so.
  useEffect(() => {
    if (phase !== 'loading') return;
    const frame = playerRef.current;
    const clickedAt = performance.now();
    let readyAt: number | null = null;
    let state: number | null = null;
    const decide = () => {
      const now = performance.now();
      const d = coverDecision({ ready: readyAt !== null, playerState: state, sinceReadyMs: readyAt === null ? 0 : now - readyAt, sinceClickMs: now - clickedAt });
      if (d === 'reveal') setPhase('shown');
    };
    const onMessage = (e: MessageEvent) => {
      if (!frame || e.source !== frame.contentWindow) return;
      const update = playerMessage(e.origin, e.data);
      if (!update) return;
      if (update.ready && readyAt === null) readyAt = performance.now();
      if (update.playerState !== undefined) state = update.playerState;
      decide();
    };
    window.addEventListener('message', onMessage);
    // Messages to a frame that has not reached the player's address yet are dropped, so keep asking.
    const tick = window.setInterval(() => {
      if (readyAt === null) frame?.contentWindow?.postMessage(PLAYER_LISTEN, PLAYER_ORIGIN);
      decide();
    }, 250);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearInterval(tick);
    };
  }, [phase]);
  if (!id) return null;

  return (
    <section id="intro" className="py-16 intro-grid" data-reveal aria-labelledby="intro-title">
      <div className="sec-head">
        <p className="eyebrow">SEE IT IN 50 SECONDS</p>
        <h2 id="intro-title">Cyphward, inside and out.</h2>
        <p className="sec-note">
          A short tour of the four areas: your domains, your office network, your cloud accounts and
          your NDPA readiness.
        </p>
      </div>

      <div>
        <div className="intro-frame preview-card">
          {playing ? (
            <>
              <iframe
                ref={playerRef}
                className="intro-player"
                src={introEmbedUrl(id, typeof window === 'undefined' ? null : window.location.origin)}
                title={INTRO_VIDEO.title}
                allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                allowFullScreen
                referrerPolicy="strict-origin-when-cross-origin"
              />
              <div className={`intro-cover${phase === 'shown' ? ' is-gone' : ''}`} aria-hidden="true">
                <img src={INTRO_VIDEO.poster} alt="" width={1920} height={1080} />
                <span className="intro-play intro-wait"><span className="intro-spinner" /></span>
              </div>
            </>
          ) : (
            <button
              type="button"
              className="intro-facade"
              onClick={() => setPhase('loading')}
              aria-label={`Play video: ${INTRO_VIDEO.title} (${INTRO_VIDEO.length})`}
            >
              <img src={INTRO_VIDEO.poster} alt="" width={1920} height={1080} loading="lazy" decoding="async" />
              <span className="intro-play" aria-hidden="true">
                <Play size={26} fill="currentColor" />
              </span>
              <span className="intro-len mono" aria-hidden="true">{INTRO_VIDEO.length}</span>
            </button>
          )}
        </div>
        <p className="text-[11px] mono text-soft mt-3">
          Plays from YouTube in privacy-enhanced mode. Nothing loads from YouTube until you press play.{' '}
          <Link to="/privacy" className="text-accent underline">Privacy policy</Link>
        </p>
      </div>
    </section>
  );
}
