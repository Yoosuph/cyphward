import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Play } from 'lucide-react';
import { INTRO_VIDEO, introEmbedUrl, introVideoId } from '../lib/introVideo';

/**
 * The landing page's intro video. Nothing from YouTube loads until the visitor presses play:
 * until then it is our own poster image. Renders nothing while no valid YouTube link is set.
 */
export default function IntroVideo() {
  const id = introVideoId();
  const [playing, setPlaying] = useState(false);
  if (!id) return null;

  return (
    <section id="intro" className="py-16" data-reveal aria-labelledby="intro-title">
      <div className="sec-head">
        <p className="eyebrow">SEE IT IN 50 SECONDS</p>
        <h2 id="intro-title">Cyphward, inside and out.</h2>
        <p className="sec-note">
          A short tour of the four areas: your domains, your office network, your cloud accounts and
          your NDPA readiness.
        </p>
      </div>

      <div className="intro-frame preview-card">
        {playing ? (
          <iframe
            className="intro-player"
            src={introEmbedUrl(id)}
            title={INTRO_VIDEO.title}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : (
          <button type="button" className="intro-facade" onClick={() => setPlaying(true)} aria-label={`Play video: ${INTRO_VIDEO.title}`}>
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
    </section>
  );
}
