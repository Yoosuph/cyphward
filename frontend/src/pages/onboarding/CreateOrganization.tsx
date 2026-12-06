import { FormEvent, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowRight, AlertCircle } from 'lucide-react';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { PUBLIC_PLANS } from '../../lib/publicPlans';
import { clearSignupIntents, parsePlanParam } from '../../lib/signupIntent';

const PLANS = PUBLIC_PLANS.map(plan => ({
  id: plan.id,
  label: plan.name,
  badge: plan.badge,
  price: `${plan.priceLabel} / 30 days`,
  desc: plan.blurb,
}));

export default function CreateOrganization() {
  const { createOrganization } = useAuth();
  const nav = useNavigate();
  const [searchParams] = useSearchParams();
  const toast = useToast();

  const [orgName, setOrgName] = useState('');
  const [plan, setPlan] = useState(() => parsePlanParam(searchParams) || 'growth');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !orgName.trim()) return;
    setBusy(true);
    setError('');

    const result = await createOrganization(orgName.trim(), plan);

    if (!result.ok) {
      setBusy(false);
      setError(result.error || 'Failed to create organization. Please try again.');
      return;
    }

    clearSignupIntents();
    toast('Workspace created.');
    nav('/onboarding/add-domain', { replace: true });
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <div>
        <h3 className="font-display text-lg font-medium text-ink mb-1">
          Name your workspace
        </h3>
        <p className="text-xs text-soft">
          Use your company's name. Teammates you invite will see it.
        </p>
      </div>

      <div className="field">
        <label htmlFor="orgName">COMPANY NAME</label>
        <input
          id="orgName"
          type="text"
          placeholder="e.g. Kano Software Studio"
          value={orgName}
          onChange={e => setOrgName(e.target.value)}
          required
          minLength={2}
          autoFocus
        />
      </div>

      <div className="space-y-2">
        <label className="text-xs mono text-soft">PLAN · 30-DAY TRIAL, NO CARD NEEDED</label>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {PLANS.map(p => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPlan(p.id)}
              aria-pressed={plan === p.id}
              className={`p-3 rounded border text-left transition-all flex flex-col justify-between ${
                plan === p.id
                  ? 'border-accent bg-accent/5 ring-1 ring-accent'
                  : 'border-line bg-inset hover:border-line-strong'
              }`}
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-xs mono font-semibold ${plan === p.id ? 'text-accent' : 'text-ink'}`}>
                    {p.label}
                  </span>
                  {plan === p.id && <div className="w-2 h-2 rounded-full bg-accent shrink-0" />}
                </div>
                {p.badge && (
                  <p className="text-[9.5px] mono text-soft tracking-wider mt-0.5">{p.badge}</p>
                )}
                <div className={`text-sm font-medium mt-1.5 ${plan === p.id ? 'text-accent' : 'text-ink'}`}>
                  {p.price}
                </div>
              </div>
              <p className="text-[11px] text-soft mt-2 leading-relaxed">{p.desc}</p>
            </button>
          ))}
        </div>
        <p className="text-[10.5px] text-soft">
          No automatic charge after the trial. Contact us for payment, renewal, or Enterprise scoping for banks and multi-account teams:{' '}
          <a className="underline" href="mailto:info@cyphward.com">Talk to us</a>.
        </p>
      </div>

      {error && (
        <div className="p-3 bg-red-500/10 border border-red-500/30 rounded text-xs mono text-red-500 flex items-start gap-2">
          <AlertCircle size={14} className="flex-none mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      <button
        type="submit"
        disabled={busy || orgName.trim().length < 2}
        className="btn btn-solid w-full justify-center"
      >
        {busy ? (
          <span>CREATING WORKSPACE…</span>
        ) : (
          <>
            CONTINUE <ArrowRight size={14} />
          </>
        )}
      </button>
    </form>
  );
}
