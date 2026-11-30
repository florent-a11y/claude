import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser, can } from "@/lib/auth";
import { db } from "@/lib/db";
import { fmtDate, periodLabel } from "@/lib/dates";
import { currencyOptions, fmtMoney } from "@/lib/money";
import { Badge, statusTone, Chips, Cols, Dash, EmptyState, TableCard, withParams, Stat } from "@/components/ui";
import { ConfirmForm } from "@/components/client";
import { ErrorNotice, base, first, requireEntity, type Search } from "../../shared";
import { allocateSuggestedAction, excludeTxAction, unmatchTxAction, updateBankAccountAction } from "../actions";
import { suggestForBank } from "@/lib/bank-allocate-services";
import { ALLOCATE_FORM, AllocateBar } from "./AllocateBar";

export const dynamic = "force-dynamic";

export default async function BankTransactions({ params, searchParams }: { params: Promise<{ entityId: string; bankAccountId: string }>; searchParams: Search }) {
  const user = await requireUser();
  const { entityId, bankAccountId } = await params;
  const sp = await searchParams;
  await requireEntity(entityId);
  const bank = await db.get("bank_accounts", bankAccountId);
  if (!bank || bank.entityId !== entityId) notFound();
  const status = first(sp.status) ?? "unmatched", month = first(sp.month), q = first(sp.q)?.toLowerCase();
  const all = await db.list("bank_transactions", { where: { entityId, bankAccountId } });
  const months = [...new Set(all.map((t) => t.date.slice(0, 7)))].sort().reverse();
  const rows = all.filter((t) => (status === "all" || t.status === status) && (!month || t.date.startsWith(month)) && (!q || t.description.toLowerCase().includes(q) || t.reference?.toLowerCase().includes(q))).sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  // The unmatched view proposes an account of the entity's chart for each line (lib/bank-allocate.ts), for the lines shown.
  const proposing = status === "unmatched";
  const shown = rows.slice(0, 500);
  const { suggestions, accounts } = proposing ? await suggestForBank(entityId, bank, shown) : { suggestions: new Map<string, never>(), accounts: [] };
  const accountOf = new Map(accounts.map((a) => [a.id, a]));
  const sure = [...suggestions.values()].filter((x) => x.confidence === "high").length;
  const journalIds = rows.map((t) => t.matchedJournalId).filter((x): x is string => Boolean(x));
  const journals = await db.getMany("journal_entries", journalIds);
  const writable = can(user, "books:write");
  const b = base(entityId);
  const here = `${b}/bank/${bank.id}`;
  const current = { status, month, q };
  const counts = { unmatched: all.filter((t) => t.status === "unmatched").length, matched: all.filter((t) => t.status === "matched").length, excluded: all.filter((t) => t.status === "excluded").length };
  const inflow = rows.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0), outflow = rows.filter((t) => t.amount < 0).reduce((s, t) => s + t.amount, 0);
  return (
    <div className="space-y-4 pb-8">
      <ErrorNotice error={first(sp.error)} ok={first(sp.ok)} />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="text-xs text-ink-500"><Link href={`${b}/bank`} className="hover:underline">Bank</Link> / {bank.name}</p><h2 className="text-xl font-bold">{bank.name} <span className="text-sm font-normal text-ink-500">{bank.bankName} {bank.accountNumber} · {bank.currency}</span></h2></div>
        <div className="flex gap-2"><Link href={`${here}/reconcile`} className="btn-secondary">Reconciliation</Link><Link href={`${here}/import`} className="btn-primary">Import statement</Link></div>
      </div>
      {writable && (
        <details className="card !py-3 text-sm">
          <summary className="cursor-pointer font-medium text-brand-700">Edit account details</summary>
          <form action={updateBankAccountAction.bind(null, entityId, bank.id)} className="mt-3 grid gap-3 md:grid-cols-[1fr_1fr_1fr_200px_auto] md:items-end">
            <label className="block"><span className="label">Name</span><input name="name" defaultValue={bank.name} required className="input" /></label>
            <label className="block"><span className="label">Bank</span><input name="bankName" defaultValue={bank.bankName} className="input" /></label>
            <label className="block"><span className="label">Account number</span><input name="accountNumber" defaultValue={bank.accountNumber} className="input" /></label>
            <label className="block"><span className="label">Currency</span>
              {all.length === 0 && !(bank.reconciliations?.length)
                ? <select name="currency" defaultValue={bank.currency} className="input">{currencyOptions().map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                : <><input value={bank.currency} disabled className="input" aria-label="Currency" /><input type="hidden" name="currency" value={bank.currency} /></>}
            </label>
            <button type="submit" className="btn-secondary">Save</button>
            {/* A foreign-currency account whose history is in rupiah (QuickBooks) is reconciled from an opening balance in its own currency. */}
            {bank.currency !== "IDR" && (
              <div className="grid gap-3 md:col-span-5 md:grid-cols-[200px_240px_1fr] md:items-end">
                <label className="block"><span className="label">Opening date</span><input name="openingDate" type="date" defaultValue={bank.openingDate} className="input" /></label>
                <label className="block"><span className="label">Opening balance ({bank.currency})</span><input name="openingBalance" inputMode="decimal" defaultValue={bank.openingBalance ?? ""} className="input" placeholder="as on the bank statement" /></label>
                <p className="text-xs text-ink-500">Only needed when this account's history was posted in rupiah, as a QuickBooks migration does: give the balance in {bank.currency} on the statement at the date you reconcile from. The books balance then counts from that balance.</p>
              </div>
            )}
          </form>
          <p className="mt-2 text-xs text-ink-500">{all.length === 0 ? "The currency is the one the bank keeps this account in (USD for a USD account). It can be corrected while no statement line is imported." : `The currency is fixed: ${all.length} statement line${all.length === 1 ? " is" : "s are"} stored in ${bank.currency}.`}</p>
        </details>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Unmatched" value={counts.unmatched} tone={counts.unmatched ? "text-amber-700" : ""} />
        <Stat label="Matched" value={counts.matched} />
        <Stat label="Money in (filtered)" value={fmtMoney(inflow, bank.currency)} />
        <Stat label="Money out (filtered)" value={fmtMoney(outflow, bank.currency)} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Chips items={[{ href: withParams(here, current, { status: "unmatched" }), label: `Unmatched (${counts.unmatched})`, active: status === "unmatched" }, { href: withParams(here, current, { status: "matched" }), label: `Matched (${counts.matched})`, active: status === "matched" }, { href: withParams(here, current, { status: "excluded" }), label: `Excluded (${counts.excluded})`, active: status === "excluded" }, { href: withParams(here, current, { status: "all" }), label: "All", active: status === "all" }]} />
        <form method="get" className="flex flex-wrap items-center gap-2">
          <input type="hidden" name="status" value={status} />
          <select name="month" defaultValue={month ?? ""} className="input !w-auto !py-1"><option value="">All months</option>{months.map((m) => <option key={m} value={m}>{periodLabel(m)}</option>)}</select>
          <input name="q" defaultValue={q} placeholder="Search description…" className="input !w-56 max-w-full !py-1" />
          <button className="btn-secondary !py-1 text-xs">Filter</button>
        </form>
      </div>
      {proposing && writable && suggestions.size > 0 && <AllocateBar action={allocateSuggestedAction.bind(null, entityId, bank.id)} suggested={suggestions.size} unmatched={shown.length} sure={sure} />}
      {rows.length === 0 ? <EmptyState title={all.length === 0 ? "No statement lines yet" : "Nothing here"} hint={all.length === 0 ? "Import a CSV export from the bank to start reconciling." : "Change the filter."} action={all.length === 0 ? <Link href={`${here}/import`} className="btn-primary">Import CSV</Link> : undefined} /> : (
        <TableCard footer={rows.length > 500 && <span>Showing 500 of {rows.length} lines.</span>}>
          <table className={`table table-data ${proposing ? "min-w-[1060px]" : "min-w-[970px]"}`}>
            <Cols widths={proposing ? [100, undefined, 136, 136, 136, 230, 132] : [122, undefined, 136, 136, 136, 100, 190]} />
            <thead><tr><th>Date</th><th>Description</th><th className="num">In</th><th className="num">Out</th><th className="num">Balance</th><th>{proposing ? "Suggested account" : "Status"}</th><th>{proposing ? "" : "Matched to"}</th></tr></thead>
            <tbody>
              {shown.map((t) => {
                const j = t.matchedJournalId ? journals.get(t.matchedJournalId) : undefined;
                const docHref = t.matchedDocument?.type === "invoice" ? `${b}/sales/${t.matchedDocument.id}` : t.matchedDocument?.type === "bill" ? `${b}/purchases/${t.matchedDocument.id}` : j ? `${b}/journal/${j.id}` : undefined;
                const docLabel = `${t.matchedDocument?.type ?? "journal"}${j ? ` ${j.number}` : ""}`;
                const hasAction = t.status === "unmatched" || (writable && (t.status === "excluded" || t.status === "matched"));
                return (
                  <tr key={t.id} className={t.status === "excluded" ? "row-muted" : ""}>
                    <td className="whitespace-nowrap">{fmtDate(t.date)}</td>
                    <td><span className="cell" title={t.description}>{t.description}</span>{t.reference && <span className="cell-sub" title={t.reference}>{t.reference}</span>}</td>
                    <td className="num text-green-700">{t.amount > 0 ? <span className="money">{fmtMoney(t.amount, bank.currency)}</span> : <Dash />}</td>
                    <td className="num text-red-700">{t.amount < 0 ? <span className="money">{fmtMoney(-t.amount, bank.currency)}</span> : <Dash />}</td>
                    <td className="num text-ink-500">{t.balance !== undefined ? <span className="money">{fmtMoney(t.balance, bank.currency)}</span> : <Dash />}</td>
                    {proposing ? (() => {
                      const sug = suggestions.get(t.id);
                      const acc = sug ? accountOf.get(sug.accountId) : undefined;
                      if (!sug || !acc) return <td className="text-xs text-ink-500" title="Nothing in this chart or in the lines booked before says where this line goes: use Match">no suggestion</td>;
                      const label = `${acc.code} ${acc.name}`;
                      return (
                        <td className="text-xs" data-testid="suggestion">
                          <label className="flex items-start gap-2">
                            {writable && <input type="checkbox" form={ALLOCATE_FORM} name="pick" value={`${t.id}|${acc.id}`} defaultChecked={sug.confidence === "high"} className="checkbox mt-0.5" aria-label={`Book this line to ${label}`} />}
                            <span className="min-w-0"><span className="cell font-medium" title={label}>{label}</span><span className="cell-sub" title={sug.why}>{sug.why}</span></span>
                          </label>
                        </td>
                      );
                    })() : <td><Badge tone={statusTone(t.status)}>{t.status}</Badge></td>}
                    <td className="text-xs">
                      {!docHref && !hasAction ? <Dash /> : t.status === "matched" ? (
                        <>
                          {docHref ? <Link href={docHref} className="cell text-brand-600 underline" title={docLabel}>{docLabel}</Link> : <Dash />}
                          {writable && <ConfirmForm action={unmatchTxAction.bind(null, entityId, bank.id, t.id)} message="Unmatch this line? The linked receipt/payment or quick journal will be reversed (voided)." className="cell-sub no-print"><button className="text-red-600 underline" type="submit">unmatch</button></ConfirmForm>}
                        </>
                      ) : (
                        <span className="flex items-center gap-2 whitespace-nowrap no-print">
                          {t.status === "unmatched" && <Link href={`${here}/tx/${t.id}`} className="btn-primary shrink-0 !px-2 !py-1 text-xs">Match</Link>}
                          {writable && t.status === "unmatched" && <form action={excludeTxAction.bind(null, entityId, bank.id, t.id)} className="shrink-0"><input type="hidden" name="back" value={withParams(here, current, {})} /><button className="text-ink-500 underline" type="submit">exclude</button></form>}
                          {writable && t.status === "excluded" && <form action={excludeTxAction.bind(null, entityId, bank.id, t.id)} className="shrink-0"><input type="hidden" name="restore" value="1" /><input type="hidden" name="back" value={withParams(here, current, {})} /><button className="text-brand-600 underline" type="submit">restore</button></form>}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableCard>
      )}
    </div>
  );
}
