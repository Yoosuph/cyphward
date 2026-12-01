import { useState } from 'react';
import { BadgeCheck, Undo2 } from 'lucide-react';
import { useListParams } from './peopleViews';
import { ActionButton, ActionDialog } from './actions';
import { ownerPost } from './ownerApi';
import { FilterBar, ListState, OwnerTable, PagerBar, SelectFilter, type Column } from './table';
import { PageHead, Pill, SearchBox, fmtDate, useOwnerView } from './ui';
import { Link } from 'react-router-dom';

/**
 * Reviewer grants (owner console, reviewer experience): every grant an organisation owner made, with the reviewer's
 * firm name and licence number as the reviewer gave them, and whether Cyphward has checked the licence number against
 * the NDPC published DPCO list. Only the platform owner records or withdraws that check, here: owner session and console
 * Origin, the licence number typed again, a note, and an owner-log row (backend/app/api/owner_reviewers.py).
 * The customer sees the dated label "Licence number checked by Cyphward against the NDPC published list on …" only
 * while the check stands and the reviewer has not changed the details since.
 */

type Row = Record<string, any>;

const CHECKS: [string, string][] = [
  ['', 'All'], ['not_checked', 'Not checked'], ['checked', 'Checked against the NDPC list'], ['outdated', 'Details changed after the check'],
  ['withdrawn', 'Check withdrawn'], ['not_given', 'Details not given yet'], ['not_applicable', 'No licence number asked'],
];
const TYPES: [string, string][] = [['', 'All'], ['dpco_practitioner', 'DPCO practitioner'], ['outsourced_dpo', 'Outsourced DPO'], ['unset', 'Not recorded']];
const STATES: [string, string][] = [['', 'All'], ['active', 'Active'], ['expired', 'Expired'], ['revoked', 'Revoked']];
const CHECK_TONE: Record<string, 'good' | 'warn' | 'neutral'> = { checked: 'good', outdated: 'warn', withdrawn: 'neutral', not_checked: 'warn' };

function CheckActions({ r, onDone }: { r: Row; onDone: () => void }) {
  const [open, setOpen] = useState<'record' | 'withdraw' | null>(null);
  const canRecord = !!r.licence_number && r.check_state !== 'checked';
  const canWithdraw = r.check_state === 'checked' || r.check_state === 'outdated';
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {canRecord && <ActionButton icon={BadgeCheck} label="RECORD CHECK" onClick={() => setOpen('record')} testId="licence-check-open" />}
      {canWithdraw && <ActionButton icon={Undo2} label="WITHDRAW" danger onClick={() => setOpen('withdraw')} testId="licence-withdraw-open" />}
      <ActionDialog
        open={open === 'record'} onClose={() => setOpen(null)} title="Record a licence check" confirmLabel="RECORD CHECK"
        typedName={r.licence_number || ''} typedWhat="the licence number" reasonMax={300} testId="licence-check-dialog"
        summary={<>
          Record that you found <span className="mono text-ink">{r.licence_number}</span> ({r.firm_name}) on the NDPC published DPCO list today.
          {' '}{r.org_name} will then see &ldquo;Licence number checked by Cyphward against the NDPC published list on&rdquo; today&rsquo;s date beside this
          reviewer&rsquo;s notes, and in packs it issues from now on. Your reason below is kept as the check&rsquo;s note. You can withdraw it later.
        </>}
        run={async (note, typed) => {
          await ownerPost(`/reviewer-grants/${r.id}/licence-check`, { confirm_licence_number: typed, note });
          onDone();
          return 'Licence check recorded.';
        }}
      />
      <ActionDialog
        open={open === 'withdraw'} onClose={() => setOpen(null)} title="Withdraw the licence check" confirmLabel="WITHDRAW CHECK" danger
        typedName={r.licence_number || ''} typedWhat="the licence number" testId="licence-withdraw-dialog"
        summary={<>{r.org_name} will see &ldquo;As provided by the reviewer. Not checked by Cyphward.&rdquo; again. Packs already issued do not change.</>}
        run={async (reason, typed) => {
          await ownerPost(`/reviewer-grants/${r.id}/licence-check/withdraw`, { confirm_licence_number: typed, reason });
          onDone();
          return 'Licence check withdrawn.';
        }}
      />
    </span>
  );
}

export function ReviewersView() {
  const { q, offset, limit, set, params } = useListParams();
  const type = params.get('type') || '';
  const check = params.get('check') || '';
  const status = params.get('status') || '';
  const { data, error, loading, placeholder, reload } = useOwnerView<Row>('/reviewer-grants', { q, type, check, status, offset, limit });
  const columns: Column<Row>[] = [
    { key: 'reviewer', label: 'Reviewer', title: true, cell: r => (
      <span className="inline-flex flex-col gap-0.5 min-w-0">
        <span className="break-all text-ink">{r.reviewer_email}</span>
        <span className="text-[11px] text-soft">{r.reviewer_type_label}</span>
      </span>) },
    { key: 'org', label: 'Organization', cell: r => <Link to={`/organizations/${r.org_id}`} className="hover:text-accent break-words">{r.org_name}</Link> },
    { key: 'details', label: 'Firm and licence (as given)', cell: r => r.firm_name
      ? <span className="break-words">{r.firm_name}{r.licence_number && <span className="block mono text-xs text-soft mt-0.5">{r.licence_number}</span>}</span>
      : <span className="text-soft">Not given yet</span> },
    { key: 'check', label: 'Licence check', cell: r => (
      <span className="inline-flex flex-col gap-1">
        <Pill tone={CHECK_TONE[r.check_state] || 'neutral'}>{r.check_label}</Pill>
        {r.licence_check_at && <span className="text-[11px] text-soft">{fmtDate(r.licence_check_at)}{r.licence_check_by ? ` · ${r.licence_check_by}` : ''}</span>}
        {r.licence_check_note && <span className="text-[11px] text-soft break-words">“{r.licence_check_note}”</span>}
      </span>) },
    { key: 'grant', label: 'Grant', cell: r => <span className="inline-flex flex-col gap-1"><Pill tone={r.grant_status === 'active' ? 'good' : 'neutral'}>{r.grant_status}</Pill>
      <span className="text-[11px] text-soft whitespace-nowrap">ends {fmtDate(r.expires_at, false)}</span></span> },
    { key: 'actions', label: 'Actions', cell: r => <CheckActions r={r} onDone={reload} /> },
  ];
  return (
    <>
      <PageHead title="Reviewers" subtitle="Reviewer grants with the firm and licence number each reviewer gave. Record a licence check only after finding the number on the NDPC published DPCO list." />
      <FilterBar>
        <SearchBox value={q} onChange={v => set({ q: v, offset: 0 })} placeholder="Search email, organization, firm or licence" />
        <SelectFilter id="rv-check" label="Licence check" value={check} options={CHECKS} onChange={v => set({ check: v, offset: 0 })} />
        <SelectFilter id="rv-type" label="Type" value={type} options={TYPES} onChange={v => set({ type: v, offset: 0 })} />
        <SelectFilter id="rv-status" label="Grant" value={status} options={STATES} onChange={v => set({ status: v, offset: 0 })} />
      </FilterBar>
      <ListState loading={loading} error={error} onRetry={reload} hasData={!!data} count={data?.items.length || 0} label="reviewer grants"
                 columns={columns.map(c => c.label)} placeholder={placeholder}
                 empty={{ title: 'No reviewer grants match', help: check || type || status ? 'Choose other filters.' : 'Grants appear here once an organization owner gives reviewer access.' }}>
        <OwnerTable caption="Reviewer grants" columns={columns} rows={(data?.items || []) as Row[]} rowKey={r => r.id}
                    sort="" dir="desc" onSort={() => {}} testId="reviewer-table" />
        {data && <PagerBar offset={offset} limit={limit} total={data.total} count={data.items.length}
                           onPage={o => set({ offset: o })} onLimit={n => set({ limit: n === 50 ? 0 : n, offset: 0 })} />}
      </ListState>
    </>
  );
}
