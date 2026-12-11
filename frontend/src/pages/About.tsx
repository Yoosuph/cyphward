import { Link } from 'react-router-dom';
import PublicShell from '../components/PublicShell';

const FACTS: { label: string; value: string; href?: string }[] = [
  { label: 'LEGAL NAME', value: 'CYPHWARD LTD' },
  { label: 'BRAND', value: 'Cyphward' },
  { label: 'CAC REGISTRATION', value: 'RC 9921694' },
  { label: 'FOUNDER', value: 'Yusuf Lawan Nuhu' },
  { label: 'INCORPORATED', value: '8 October 2026' },
  { label: 'LOCATION', value: 'Kano, Kano State, Nigeria' },
  { label: 'COUNTRY', value: 'Nigeria' },
  { label: 'GENERAL', value: 'info@cyphward.com', href: 'mailto:info@cyphward.com' },
  { label: 'PRIVACY', value: 'privacy@cyphward.com', href: 'mailto:privacy@cyphward.com' },
  { label: 'LEGAL', value: 'legal@cyphward.com', href: 'mailto:legal@cyphward.com' },
  { label: 'SECURITY', value: 'security@cyphward.com', href: 'mailto:security@cyphward.com' },
];

const PROFILES = [
  { label: 'X', href: 'https://x.com/cyphward' },
  { label: 'INSTAGRAM', href: 'https://www.instagram.com/cyphward_/' },
  { label: 'LINKEDIN', href: 'https://www.linkedin.com/company/cyphward/' },
  { label: 'YOUTUBE', href: 'https://www.youtube.com/@Cyphward' },
];

export default function About() {
  return (
    <PublicShell
      eyebrow="ABOUT"
      title={
        <>
          The company behind <em>the score.</em>
        </>
      }
      lede="Cyphward Ltd helps Nigerian businesses find and fix security weaknesses across their domains, office networks and cloud accounts, and track their NDPA readiness. Domain ownership is verified before scanning, and cloud checks are read-only."
    >
      <div className="space-y-10 text-sm text-soft leading-relaxed">
        <section className="space-y-3 about-section" data-reveal>
          <p className="eyebrow">01 · COMPANY</p>
          <h2 className="font-display text-2xl font-medium text-ink">A Nigerian company, based in Kano</h2>
          <p>
            Cyphward is built by CYPHWARD LTD, also known as Cyphward Limited.
            The company is registered with Nigeria’s Corporate Affairs Commission
            (CAC), RC 9921694, and was incorporated on 8 October 2026. It is based
            in Kano, Kano State, Nigeria.
          </p>
          <p>
            Our founder is Yusuf Lawan Nuhu. Contact us at{' '}
            <a href="mailto:info@cyphward.com" className="text-accent underline">info@cyphward.com</a>.
            Our official LinkedIn, X, Instagram and YouTube profiles are linked below.
          </p>
        </section>
        <section className="space-y-3 about-section" data-reveal>
          <p className="eyebrow">02 · METHOD</p>
          <h2 className="font-display text-2xl font-medium text-ink">What we check</h2>
          <p>
            A scan covers SPF and DMARC, security headers, TLS certificates, open ports
            and known weaknesses on the sites you verify. Verified domains are checked
            again every day. The report is written so a founder or a board can read it
            without a security team translating it.
          </p>
          <p>
            Nothing is scanned until you prove the domain is yours, with a DNS TXT
            record. Cyphward is built with Nigeria’s Data Protection Act 2023 in mind.
          </p>
          <p>
            Inside your office, Internal Security uses a small sensor on your own
            hardware, installed with one command on Linux or Windows. Each scan maps the
            devices and services on your network and runs 12 built-in checks that are
            unauthenticated and non-destructive: no password guessing, no account
            lockouts. Internal Security is included on Scale.
          </p>
          <p>
            In the cloud, Cloud Security runs read-only checks on your AWS and Microsoft
            365 accounts when you start them. It has no write access and never reads your
            files, database rows or emails. Cloud Security is included on Scale.
          </p>
        </section>

        <section className="space-y-3 about-section" data-reveal>
          <p className="eyebrow">03 · AUDIENCE</p>
          <h2 className="font-display text-2xl font-medium text-ink">Who it is for</h2>
          <p>
            A Nigerian business that wants a clear, honest picture of its security:
            from a small company on Starter (₦15,000), a compliance team on Growth (₦25,000),
            to fintechs and regulated teams running Internal Security and read-only AWS &amp;
            Microsoft 365 Cloud Security on Scale (₦120,000) or Enterprise.{' '}
            <Link to="/pricing" className="text-accent underline">See pricing</Link>.
          </p>
          <p>
            Yusuf Lawan Nuhu founded Cyphward Ltd in 2026. The product is in testing
            with real users, and it is being built with the iDICE Founders Lab, Cohort 2.
          </p>
        </section>

        <section className="about-section" data-reveal>
          <p className="eyebrow">04 · RECORD</p>
          <h2 className="font-display text-2xl font-medium text-ink mb-4">Company details</h2>
          <dl className="panel p-6 md:p-8 grid sm:grid-cols-2 gap-x-8 gap-y-5">
            {FACTS.map(fact => (
              <div key={fact.label}>
                <dt className="eyebrow mb-1">{fact.label}</dt>
                <dd className="text-sm text-ink">
                  {fact.href ? (
                    <a className="mono hover:text-accent" href={fact.href}>{fact.value}</a>
                  ) : (
                    fact.value
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="space-y-3 about-section" data-reveal>
          <p className="eyebrow">05 · ONLINE</p>
          <h2 className="font-display text-2xl font-medium text-ink">Profiles</h2>
          <p>The same name, Cyphward, on each of these:</p>
          <ul className="flex flex-wrap gap-3">
            {PROFILES.map(profile => (
              <li key={profile.href}>
                <a
                  href={profile.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-ghost text-xs py-2 px-3"
                >
                  {profile.label}
                </a>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </PublicShell>
  );
}
