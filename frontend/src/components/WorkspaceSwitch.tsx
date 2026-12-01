import { Link } from 'react-router-dom';

/**
 * The switch between a person's own organisation and the organisations they review (reviewer experience).
 * One account, two places: "My organisation" (/overview) and "Client reviews" (/reviews). Shown only to people who
 * have both a membership and at least one active reviewer grant. Access to each is still decided by the server.
 */
export default function WorkspaceSwitch({ current }: { current: 'org' | 'reviews' }) {
  const base = 'inline-flex items-center px-1.5 sm:px-2.5 py-1 text-[10px] sm:text-[11px] mono font-semibold whitespace-nowrap transition-colors touch-target';
  const on = 'bg-ink text-bg';
  const off = 'text-soft hover:text-ink';
  return (
    <nav aria-label="Workspace" className="inline-flex items-stretch rounded border border-line bg-inset/40 overflow-hidden" data-testid="workspace-switch"
         style={{ transitionDuration: 'var(--motion-fast)' }}>
      <Link to="/overview" aria-current={current === 'org' ? 'page' : undefined} className={`${base} ${current === 'org' ? on : off}`} data-testid="switch-org">
        <span className="sm:hidden">MY ORG</span><span className="hidden sm:inline">MY ORGANISATION</span>
      </Link>
      <Link to="/reviews" aria-current={current === 'reviews' ? 'page' : undefined} className={`${base} border-l border-line ${current === 'reviews' ? on : off}`}
            data-testid="reviews-link">
        <span className="sm:hidden">REVIEWS</span><span className="hidden sm:inline">CLIENT REVIEWS</span>
      </Link>
    </nav>
  );
}
