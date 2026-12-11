import { Link } from 'react-router-dom';
import { Check, ArrowRight, Cloud, Network } from 'lucide-react';
import PublicShell from '../components/PublicShell';
import { ENTERPRISE_PLAN, PUBLIC_PLANS } from '../lib/publicPlans';

const SHARED_CHECKS = [
  'You prove the domain is yours with a DNS TXT record before a scan starts',
  'Published SPF and DMARC policies; these checks do not establish mail delivery or prevent all impersonation',
  'Security headers, including HSTS, CSP and clickjacking protection',
  'TLS certificate health, open ports, and known-CVE template matches (matches reported; clean results not proven)',
  'Scores only when coverage supports them, with partial and unassessed results clearly labelled',
  'Remediation guidance, supported rechecks, and automatic scheduling within your scan allowance',
];

const CLOUD_SECURITY_CHECKS = [
  'AWS: 11 read-only checks covering IAM MFA, root security, public S3 buckets, encryption, RDS exposure, open admin ports, and CloudTrail',
  'Microsoft 365: 7 read-only checks covering admin MFA, user MFA coverage, security defaults / Conditional Access, legacy authentication, global admin count, guest invites, and audit logging',
  'Zero write access and zero static AWS keys — AWS connects via cross-account sts:AssumeRole with a unique server-generated ExternalId',
  'Cloud Security checks configuration settings only: it never reads S3 files, database rows, emails or documents',
];

const INTERNAL_SECURITY_CHECKS = [
  'One command installs the sensor: curl -fsSL https://cyphward.com/install-sensor.sh | sudo sh on Linux, or irm https://cyphward.com/install-sensor.ps1 | iex in Windows PowerShell. Your workspace gives you the full command with a one-time enrollment token.',
  'Active Directory: SMBv1 Protocol Enabled, SMB Signing Not Required, Anonymous or Cleartext LDAP Exposure. Remote access: Insecure Remote Administration (Telnet/WinRM/VNC/RDP-NLA). Exposed services: Unauthenticated Redis, Unauthenticated Docker Daemon API, Unauthenticated MongoDB, Unauthenticated Elasticsearch / OpenSearch, Unauthenticated Memcached, Exposed Internal Admin Panels, Cleartext or Anonymous FTP. Internal TLS: Weak Internal TLS or Expired Certificate',
  'Every check is unauthenticated and non-destructive: no password guessing, no account lockouts',
  'The sensor runs on your hardware, under your control. Up to 2 sensors on Scale; up to 25 on Enterprise',
];

export default function Pricing() {
  return (
    <PublicShell
      eyebrow="PRICING"
      wide
      title={
        <>
          Start outside. <em>Add inside and cloud.</em>
        </>
      }
      lede="Starter is ₦15,000, Growth is ₦25,000, and Scale (with Internal Security sensors and read-only Cloud Security for AWS & Microsoft 365) is ₦120,000 per 30-day period. Start with a 30-day trial — no card required."
    >
      <div className="pricing-grid">
        {PUBLIC_PLANS.map((plan, idx) => (
          <article key={plan.id} className={`pricing-card ${plan.featured ? 'featured' : ''} rise-in rise-in-${Math.min(idx + 3, 5)}`}>
            <div className="flex justify-between items-center mb-6 gap-2">
              <span className="tag w-fit">{plan.name.toUpperCase()}</span>
              {plan.badge && (
                <span className={`tag text-[9px] ${plan.featured ? 'acc' : ''}`}>{plan.badge}</span>
              )}
            </div>
            <h2 className="font-display text-3xl font-medium">{plan.name}</h2>
            <p className="text-xs mono text-soft mt-2 mb-6">{plan.blurb}</p>
            <p className="pricing-price">
              <span className="pricing-amount">{plan.priceLabel}</span>
              <span className="pricing-unit">/ 30 days</span>
            </p>
            {plan.annualNote && (
              <p className="text-[11px] mono text-soft -mt-3 mb-4">Annual billing: {plan.annualNote}</p>
            )}
            <ul className="pricing-points">
              {plan.points.map(point => (
                <li key={point}>
                  <Check size={14} className="text-ok flex-none mt-0.5" />
                  <span>{point}</span>
                </li>
              ))}
            </ul>
            <Link to={`/signup?plan=${plan.id}`} className={`btn ${plan.featured ? 'btn-solid' : 'btn-ghost'} w-full justify-center`}>
              {plan.cta} <ArrowRight size={14} />
            </Link>
          </article>
        ))}
      </div>

      {/* Institutional / Enterprise tier */}
      <article className="mt-6 panel p-6 md:p-8 border-line-strong" data-reveal>
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tag">{ENTERPRISE_PLAN.name.toUpperCase()}</span>
              <span className="tag acc text-[9px]">{ENTERPRISE_PLAN.badge}</span>
            </div>
            <h2 className="font-display text-2xl md:text-3xl font-medium">
              {ENTERPRISE_PLAN.name} — <span className="text-accent">{ENTERPRISE_PLAN.priceLabel}</span>
            </h2>
            <p className="text-sm text-soft leading-relaxed">{ENTERPRISE_PLAN.blurb}</p>
          </div>
          <Link to="/contact" className="btn btn-solid whitespace-nowrap self-start lg:self-center">
            {ENTERPRISE_PLAN.cta} <ArrowRight size={14} />
          </Link>
        </div>
        <ul className="mt-6 pt-6 border-t border-line grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs text-soft">
          {ENTERPRISE_PLAN.points.map(point => (
            <li key={point} className="flex items-start gap-2">
              <Check size={14} className="text-ok flex-none mt-0.5" />
              <span>{point}</span>
            </li>
          ))}
        </ul>
      </article>

      <p className="text-xs mono text-soft mt-6 text-center">
        All self-serve plans include external domain scanning. Growth adds full NDPA/GAID Compliance workflows. Scale and Enterprise add Internal Security network sensors and read-only Cloud Security for AWS and Microsoft 365.
        Requirement references remain pending professional review; packs support preparation and are not a compliance determination.
      </p>

      <section className="mt-14" data-reveal>
        <p className="eyebrow mb-3">ON EVERY PLAN</p>
        <h2 className="font-display text-2xl font-medium mb-5">What external scans cover.</h2>
        <ul className="panel shared-checks p-6 md:p-8 text-sm text-soft">
          {SHARED_CHECKS.map((item, index) => (
            <li key={item}>
              <span className="shared-index">0{index + 1}</span>
              <span>{item}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-10" data-reveal>
        <p className="eyebrow mb-3 flex items-center gap-1.5">
          <Cloud size={12} className="text-accent" aria-hidden="true" /> SCALE &amp; ENTERPRISE · READ-ONLY CLOUD SECURITY
        </p>
        <h2 className="font-display text-2xl font-medium mb-5">What Cloud Security checks cover.</h2>
        <ul className="panel shared-checks p-6 md:p-8 text-sm text-soft">
          {CLOUD_SECURITY_CHECKS.map((item, index) => (
            <li key={item}>
              <span className="shared-index">0{index + 1}</span>
              <span>{item}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-10" data-reveal>
        <p className="eyebrow mb-3 flex items-center gap-1.5">
          <Network size={12} className="text-accent" aria-hidden="true" /> SCALE &amp; ENTERPRISE · INTERNAL NETWORK SENSORS
        </p>
        <h2 className="font-display text-2xl font-medium mb-5">What Internal Security checks cover.</h2>
        <ul className="panel shared-checks p-6 md:p-8 text-sm text-soft">
          {INTERNAL_SECURITY_CHECKS.map((item, index) => (
            <li key={item}>
              <span className="shared-index">0{index + 1}</span>
              <span className="break-words">{item}</span>
            </li>
          ))}
        </ul>
      </section>

      <section className="mt-14 panel p-6 md:p-8" data-reveal>
        <p className="eyebrow mb-3">SCOPE AND ALLOWANCES</p>
        <h2 className="font-display text-2xl font-medium mb-3">Know what is included.</h2>
        <div className="space-y-3 text-sm text-soft leading-relaxed">
          <p>Scheduled and manually launched assessments share the monthly scan allowance across your domains. Queued and failed jobs count too. Allowances reset on the first day of each calendar month in UTC; paid periods last 30 days (or 12 months on annual invoicing). Daily scheduling can pause when you reach the allowance.</p>
          <p>Reports, assessment snapshots and NDPA readiness packs use the shared report allowance according to the action shown in the app. Domain count is not a promise of unlimited discovered hosts or checks: each assessment records its caps, omissions and coverage.</p>
          <p>Plans include product support. Guided onboarding, hands-on remediation, legal review and audit filing require an agreed scope and separate quote. Cyphward does not replace your mail provider, security adviser or licensed DPCO.</p>
        </div>
      </section>

      <section className="mt-14 panel p-6 md:p-8" data-reveal>
        <p className="eyebrow mb-3">PAYMENT</p>
        <h2 className="font-display text-2xl font-medium mb-3">Try it first. Agree continuation with us.</h2>
        <p className="text-sm text-soft leading-relaxed">
          Your trial starts when you create the workspace and lasts 30 days, with the chosen plan's limits.
          There is no automatic charge or automatic paid renewal. After the trial, new scans, cloud checks and report generation pause until payment or an explicit trial extension is confirmed.
          An open invoice is not payment confirmation. Use{' '}
          <Link to="/contact" className="text-accent underline">Contact</Link> to arrange payment, annual invoicing, Enterprise scoping, renewal or a plan change.
          Fees already paid follow the{' '}
          <Link to="/terms" className="text-accent underline">Terms of Service</Link>.
        </p>
      </section>
    </PublicShell>
  );
}
