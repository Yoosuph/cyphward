import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ArrowRight, Check, Terminal, Globe, Network, Cloud, ClipboardCheck } from 'lucide-react';
import SocialFloat from '../components/SocialFloat';
import PublicHeader from '../components/PublicHeader';
import PublicFooter from '../components/PublicFooter';
import { usePageMotion } from '../lib/usePageMotion';
import StrataField from '../components/StrataField';
import ScoreRing from '../components/ScoreRing';
import Meter from '../components/Meter';
import IntroVideo from '../components/IntroVideo';

const INSTALL_NOTE = 'Your workspace gives you the full command with a one-time enrollment token.';

const AREAS = [
  { id: 'outside', idx: '01', name: 'OUTSIDE', plan: 'EVERY PLAN', icon: Globe,
    headline: 'Check your domains from the outside.',
    points: [
      'Prove the domain is yours with a DNS TXT record before any scan',
      'SPF and DMARC policies, security headers and TLS certificate health',
      'Open ports on your public addresses and known-CVE template matches',
      'Verified domains rechecked every day within your scan allowance, with a score when coverage supports it',
    ],
    limit: 'Matches are reported; a clean run is not proof of absence.' },
  { id: 'inside', idx: '02', name: 'INSIDE', plan: 'SCALE', icon: Network,
    headline: 'One command installs a sensor. Each scan maps your network live.',
    points: [
      'A customer-controlled sensor on Linux or Windows',
      'Devices and services mapped as each scan runs',
      '12 built-in checks, from SMB signing to unauthenticated databases',
      'Up to 2 sensors on Scale',
    ],
    limit: 'Unauthenticated, non-destructive checks only.' },
  { id: 'cloud', idx: '03', name: 'CLOUD', plan: 'SCALE', icon: Cloud,
    headline: 'Run read-only checks on your AWS and Microsoft 365 accounts.',
    points: [
      '11 AWS checks, including root and IAM MFA, public S3 buckets, encryption and CloudTrail',
      '7 Microsoft 365 checks, including admin MFA, legacy authentication, guest invites and audit logging',
      'No write access and no static AWS keys',
      'Up to 5 accounts on Scale',
    ],
    limit: 'Configuration only: never your files, rows or emails.' },
  { id: 'compliance', idx: '04', name: 'COMPLIANCE', plan: 'GROWTH', icon: ClipboardCheck,
    headline: 'Track your NDPA readiness and share it with your DPO.',
    points: [
      'NDPA questionnaires with owners and expiry reminders',
      'Incident records, document drafts and approval history',
      'Dated NDPA readiness packs from frozen assessment snapshots',
      'Time-limited reviewer access for your DPO or a DPCO',
    ],
    limit: 'Supports preparation; not legal advice.' },
];

const FIX_STEPS = [
  { name: 'Find', detail: 'Plain-English findings with what was observed and why it matters.' },
  { name: 'Assign an owner', detail: 'Outside findings become tasks with one owner. Team roles on Growth.' },
  { name: 'Follow the guide', detail: 'Step-by-step remediation guidance for the fix.' },
  { name: 'Recheck', detail: 'Rerun the check where supported to see whether the issue is still there.' },
];

type PreviewTab = 'outside' | 'inside' | 'cloud' | 'compliance';

const PREVIEW_TABS: { id: PreviewTab; label: string }[] = [
  { id: 'outside', label: 'OUTSIDE' },
  { id: 'inside', label: 'INSIDE' },
  { id: 'cloud', label: 'CLOUD' },
  { id: 'compliance', label: 'COMPLIANCE' },
];

const INSIDE_SAMPLE = [
  { ip: '192.168.0.21', device: 'printer', service: '21/ftp', finding: 'Cleartext or Anonymous FTP' },
  { ip: '192.168.0.5', device: 'file server', service: '445/smb', finding: 'SMB Signing Not Required' },
  { ip: '192.168.0.40', device: 'dev box', service: '6379/redis', finding: 'Unauthenticated Redis' },
];

const CLOUD_SAMPLE: { title: string; state: 'PASS' | 'REVIEW' }[] = [
  { title: 'AWS root account MFA enabled', state: 'PASS' },
  { title: 'No publicly accessible S3 buckets', state: 'PASS' },
  { title: 'Legacy authentication protocols blocked in Entra ID', state: 'REVIEW' },
  { title: 'All Microsoft 365 administrators have MFA registered', state: 'PASS' },
];

const READINESS_SAMPLE = [
  { area: 'Lawful basis & consent', done: 3, total: 4 },
  { area: 'Security measures', done: 5, total: 6 },
  { area: 'Data protection officer', done: 2, total: 3 },
  { area: 'Breach response (72h)', done: 1, total: 3 },
];

export default function Landing() {
  const nav = useNavigate();
  const [previewTab, setPreviewTab] = useState<PreviewTab>('outside');

  const motionRef = usePageMotion<HTMLElement>();

  const handleGetStarted = () => {
    // Real flow only: no mock sessions. Send visitors to create a real account.
    nav('/signup', { replace: true });
  };

  return (
    <div className="landing-wrap">
      {/* Background Strata field */}
      <StrataField variant="hero" opacity={0.6} />

      <PublicHeader />

      {/* Hero Section */}
      <main ref={motionRef} className="landing-container relative z-10">
        <section className="hero-sec">
          <div className="inline-block rise-in">
            <div className="telemetry-pill">
              <span>FOR NIGERIAN BUSINESSES · SECURITY &amp; COMPLIANCE</span>
            </div>
          </div>

          <h1 className="hero-h1 max-w-4xl rise-in rise-in-2">
            End-to-end security and compliance, <em>inside and out.</em>
          </h1>

          <p className="hero-desc rise-in rise-in-3">
            Cyphward checks your domains from the outside, maps your office network from the
            inside, runs read-only checks on your AWS and Microsoft 365 accounts, and tracks your
            NDPA readiness, all in one workspace.
          </p>

          <div className="hero-ctas rise-in rise-in-4">
            <button className="btn btn-solid text-sm py-3.5 px-6 hover-lift" onClick={handleGetStarted}>
              START YOUR 30-DAY TRIAL <ArrowRight size={14} />
            </button>
            <a href="#areas" className="btn-mini py-3 text-xs">
              SEE HOW IT WORKS ↓
            </a>
          </div>

          <p className="text-xs mono text-soft mt-4">No card required. Plan limits apply. Internal Security and Cloud Security are on Scale. Paid continuation is arranged manually.</p>

          {/* Interactive example, clearly marked as synthetic. */}
          <div className="preview-card mt-12 hover-lift rise-in rise-in-5">
            <div className="preview-head">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-accent" />
                <span>EXAMPLE WORKSPACE · SAMPLE DATA</span>
              </div>
              <div className="preview-tabs flex flex-wrap gap-2">
                {PREVIEW_TABS.map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={previewTab === tab.id}
                    className={`chip text-[10px] py-0.5 px-2 ${previewTab === tab.id ? 'on' : ''}`}
                    onClick={() => setPreviewTab(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 bg-raised items-center">
              {previewTab === 'outside' && (
                <>
                  <div data-preview="outside" className="lg:col-span-5 flex flex-col items-center justify-center py-2 border-b lg:border-b-0 lg:border-r border-line pr-0 lg:pr-6">
                    <ScoreRing score={79} max={100} size={200} trend={1} />
                    <p className="ring-note mt-3">OUTSIDE SCORE OUT OF 100 · 4 PILLARS</p>
                  </div>
                  <div className="lg:col-span-7 space-y-3">
                    <div className="flex items-center justify-between pb-2 border-b border-line">
                      <span className="eyebrow">SCORE BREAKDOWN</span>
                      <span className="text-xs mono text-soft">SAMPLE</span>
                    </div>
                    <div className="sub-row">
                      <span className="sub-lbl mono">NETWORK &amp; DNS</span>
                      <span className="sub-val text-lg">21</span>
                      <Meter pct={84} variant="ok" />
                      <span className="delta mono up">+2</span>
                    </div>
                    <div className="sub-row">
                      <span className="sub-lbl mono">WEB &amp; APPS</span>
                      <span className="sub-val text-lg">27</span>
                      <Meter pct={77} variant="warn" />
                      <span className="delta mono down">-3</span>
                    </div>
                    <div className="sub-row">
                      <span className="sub-lbl mono">ENCRYPTION</span>
                      <span className="sub-val text-lg">22</span>
                      <Meter pct={88} variant="ok" />
                      <span className="delta mono up">+1</span>
                    </div>
                    <div className="sub-row">
                      <span className="sub-lbl mono">EXPOSURE</span>
                      <span className="sub-val text-lg">9</span>
                      <Meter pct={60} variant="warn" />
                      <span className="delta mono down">-1</span>
                    </div>
                  </div>
                </>
              )}

              {previewTab === 'inside' && (
                <div data-preview="inside" className="col-span-12 py-3">
                  <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                    <div>
                      <h4 className="font-display text-lg font-medium">Internal Security</h4>
                      <p className="text-xs mono text-soft">Office sensor · 14 devices · 3 issues</p>
                    </div>
                    <span className="tag acc">SAMPLE NETWORK</span>
                  </div>
                  <ul className="space-y-2">
                    {INSIDE_SAMPLE.map(row => (
                      <li key={row.ip} className="p-3 bg-inset border border-line rounded grid grid-cols-1 md:grid-cols-12 gap-1 md:gap-3 items-center">
                        <span className="md:col-span-3 text-xs mono text-ink">{row.ip}</span>
                        <span className="md:col-span-3 text-[11px] mono text-soft">{row.device} · {row.service}</span>
                        <span className="md:col-span-6 text-sm font-medium break-words">{row.finding}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {previewTab === 'cloud' && (
                <div data-preview="cloud" className="col-span-12 py-3">
                  <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                    <div>
                      <h4 className="font-display text-lg font-medium">Cloud Security</h4>
                      <p className="text-xs mono text-soft">Read-only checks on connected accounts</p>
                    </div>
                    <span className="tag acc">SAMPLE ACCOUNTS</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                    {['AWS', 'Microsoft 365'].map(name => (
                      <div key={name} className="p-3 bg-inset border border-line rounded">
                        <div className="text-sm font-medium">{name}</div>
                        <div className="text-[11px] mono text-soft">Read-only</div>
                      </div>
                    ))}
                  </div>
                  <ul className="space-y-2">
                    {CLOUD_SAMPLE.map(row => (
                      <li key={row.title} className="p-3 bg-inset border border-line rounded flex items-center justify-between gap-3">
                        <span className="text-sm break-words min-w-0">{row.title}</span>
                        <span className={`st ${row.state === 'PASS' ? 'ok' : 'warn'}`}><i />{row.state}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {previewTab === 'compliance' && (
                <div data-preview="compliance" className="col-span-12 py-3">
                  <div className="flex flex-wrap justify-between items-start gap-3 mb-4">
                    <div>
                      <h4 className="font-display text-lg font-medium">NDPA readiness</h4>
                      <p className="text-xs mono text-soft">Four areas, tracked and shared with your DPO</p>
                    </div>
                    <span className="tag acc">SAMPLE</span>
                  </div>
                  <div className="space-y-3">
                    {READINESS_SAMPLE.map(row => (
                      <div key={row.area}>
                        <div className="flex justify-between gap-3 text-sm mb-1">
                          <span className="min-w-0 break-words">{row.area}</span>
                          <span className="mono text-xs text-soft">{row.done}/{row.total}</span>
                        </div>
                        <Meter pct={Math.round((row.done / row.total) * 100)} variant={row.done / row.total >= 0.75 ? 'ok' : 'warn'} />
                      </div>
                    ))}
                  </div>
                  <div className="mt-4 p-3 bg-inset border border-line rounded flex items-center justify-between gap-3">
                    <span className="text-sm">NDPA readiness pack · PDF</span>
                    <span className="tag">PDF</span>
                  </div>
                </div>
              )}
            </div>

            <div className="px-6 py-3 border-t border-line bg-inset flex items-center justify-between">
              <span className="text-xs mono text-soft flex items-center gap-2">
                <Terminal size={13} className="text-accent" /> SAMPLE DATA · YOUR WORKSPACE SHOWS YOUR OWN RESULTS
              </span>
              <button type="button" className="stat-link tap-row text-xs" onClick={handleGetStarted}>
                GET STARTED <ArrowRight size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
        </section>

        {/* Product scope and trial terms. */}
        <section className="stat-matrix" data-reveal>
          <div className="stat-matrix-cell">
            <div className="stat-matrix-val text-accent">4 AREAS</div>
            <div className="stat-matrix-lbl">OUTSIDE · INSIDE · CLOUD · COMPLIANCE</div>
          </div>
          <div className="stat-matrix-cell">
            <div className="stat-matrix-val text-ok">30 DAYS</div>
            <div className="stat-matrix-lbl">TRIAL · NO CARD REQUIRED</div>
          </div>
          <div className="stat-matrix-cell">
            <div className="stat-matrix-val">0</div>
            <div className="stat-matrix-lbl">WRITE ACCESS TO YOUR CLOUD ACCOUNTS</div>
          </div>
          <div className="stat-matrix-cell">
            <div className="stat-matrix-val">0–100</div>
            <div className="stat-matrix-lbl">SCORE WHEN COVERAGE SUPPORTS IT</div>
          </div>
        </section>

        {/* The 50-second intro film; hidden until INTRO_VIDEO.url holds a YouTube link. */}
        <IntroVideo />

        {/* The four areas, in the advert's order. */}
        <section id="areas" className="py-16" data-reveal>
          <div className="sec-head">
            <p className="eyebrow">END TO END</p>
            <h2>Four areas, one workspace.</h2>
            <p className="sec-note">
              Your public domains, your office network, your cloud accounts and your NDPA
              readiness: each area shows what was checked, what was found and what to do next.
            </p>
          </div>

          <div className="areas-grid">
            {AREAS.map(area => (
              <article key={area.id} id={area.id} className="panel p-6 md:p-8">
                <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                  <span className="eyebrow flex items-center gap-2">
                    <area.icon size={14} className="text-accent" aria-hidden="true" />
                    {area.idx} {area.name}
                  </span>
                  <span className={`tag ${area.plan === 'EVERY PLAN' ? '' : 'acc'}`}>{area.plan}</span>
                </div>
                <h3 className="font-display text-2xl font-medium mb-4">{area.headline}</h3>
                <ul className="space-y-2.5 mb-5">
                  {area.points.map(point => (
                    <li key={point} className="flex items-start gap-2.5 text-xs mono">
                      <Check size={14} className="text-ok flex-none mt-0.5" aria-hidden="true" />
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
                {area.id === 'inside' && (
                  <div className="mb-4">
                    <code className="block p-3 bg-inset border border-line rounded mono text-xs [overflow-wrap:anywhere]">
                      curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh
                    </code>
                    <p className="text-[11px] mono text-soft mt-2">{INSTALL_NOTE}</p>
                  </div>
                )}
                <p className="text-[11px] mono text-soft">{area.limit}</p>
              </article>
            ))}
          </div>
        </section>

        {/* Fixing findings: the loop every area feeds. */}
        <section id="fix" className="py-16" data-reveal>
          <div className="sec-head">
            <p className="eyebrow">EVERY PLAN · TEAM ROLES ON GROWTH</p>
            <h2>Then fix what you find.</h2>
          </div>
          <ol className="fix-steps">
            {FIX_STEPS.map((step, index) => (
              <li key={step.name} className="panel p-5">
                <span className="tag mb-3">0{index + 1}</span>
                <h3 className="font-display text-xl font-medium mb-2">{step.name}</h3>
                <p className="text-xs mono text-soft leading-relaxed">{step.detail}</p>
              </li>
            ))}
          </ol>
          <p className="text-xs mono text-soft mt-4">
            Incomplete checks stay inconclusive; closing a task by hand is kept separate from a verified recheck.
          </p>

          <div className="panel p-5 mt-8 text-sm text-soft leading-relaxed">
            <p>
              Requirement references are pending professional review. Readiness packs support preparation;
              they are not legal advice, a compliance determination or a Compliance Audit Return. Ask a
              qualified adviser about applicability and filing.
            </p>
            <Link className="stat-link tap-row text-xs mt-3" to="/pricing">SEE PLANS <ArrowRight size={12} aria-hidden="true" /></Link>
          </div>
        </section>

        {/* Teams & roles */}
        <section id="teams" className="py-16" data-reveal>
          <div className="sec-head">
            <p className="eyebrow">TEAM COLLABORATION · GROWTH</p>
            <h2>One workspace, the right access for everyone.</h2>
            <p className="sec-note">
              Invite colleagues by email and give each person a role — security, IT and
              leadership all work from the same scores, findings, fix guides and reports.
            </p>
          </div>

          <div className="teams-grid">
            <div className="panel p-6">
              <span className="tag w-fit mb-3">ROLE 01</span>
              <h3 className="font-display text-xl font-medium mb-2">Owner</h3>
              <p className="text-xs mono text-soft leading-relaxed mb-4">
                Full control of the workspace, including settings and membership.
              </p>
              <ul className="space-y-2.5 text-xs mono text-soft">
                <li className="flex items-start gap-2">
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  Invite people and set their roles
                </li>
                <li className="flex items-start gap-2">
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  Change workspace settings and company profile
                </li>
              </ul>
            </div>

            <div className="panel p-6">
              <span className="tag w-fit mb-3">ROLE 02</span>
              <h3 className="font-display text-xl font-medium mb-2">Admin</h3>
              <p className="text-xs mono text-soft leading-relaxed mb-4">
                You can invite people, change settings, and manage findings.
              </p>
              <ul className="space-y-2.5 text-xs mono text-soft">
                <li className="flex items-start gap-2">
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  Add teammates by email, any role
                </li>
                <li className="flex items-start gap-2">
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  Work through findings and fixes together
                </li>
              </ul>
            </div>

            <div className="panel p-6">
              <span className="tag w-fit mb-3">ROLE 03</span>
              <h3 className="font-display text-xl font-medium mb-2">Member</h3>
              <p className="text-xs mono text-soft leading-relaxed mb-4">
                You can view findings, scans, and reports.
              </p>
              <ul className="space-y-2.5 text-xs mono text-soft">
                <li className="flex items-start gap-2">
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  See scores and step-by-step fix guides
                </li>
                <li className="flex items-start gap-2">
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  Download board-ready reports
                </li>
              </ul>
            </div>
          </div>

          <div className="teams-foot">
            <p className="text-xs mono text-soft">
              INVITE BY EMAIL · CHANGE ROLES ANYTIME · OWNER, ADMIN OR MEMBER
            </p>
            <button className="btn btn-solid text-sm py-3 px-6" onClick={handleGetStarted}>
              INVITE YOUR TEAM <ArrowRight size={14} />
            </button>
          </div>
        </section>

        {/* Final CTA Banner */}
        <section className="my-20 text-center py-16 panel bg-inset border-line-strong" data-reveal>
          <p className="eyebrow mb-3">30-DAY TRIAL · NO CARD REQUIRED</p>
          <h2 className="font-display text-4xl font-medium mb-4 max-w-xl mx-auto">
            Start with one domain. Add your office and cloud when you're ready.
          </h2>
          <p className="text-sm mono text-soft max-w-lg mx-auto mb-8">
            Create a workspace and verify a domain you own. Choose Starter, Growth or Scale; Internal Security and Cloud Security are on Scale, and included quotas apply during the trial. We confirm payment manually before paid continuation.
          </p>
          <div className="flex justify-center gap-4 flex-wrap">
            <Link to="/signup" className="btn btn-solid py-3 px-8 text-sm">
              START YOUR 30-DAY TRIAL <ArrowRight size={14} />
            </Link>
            <Link to="/login" className="btn btn-ghost py-3 px-8 text-sm">
              SIGN IN
            </Link>
          </div>
        </section>
      </main>

      {/* Footer */}
      <PublicFooter anchorPrefix="" newsletter />

      <SocialFloat />
    </div>
  );
}
