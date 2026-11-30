import Link from "next/link";
import { requireUser, can } from "@/lib/auth";
import { db } from "@/lib/db";
import { fmtDate, periodLabel, periodOf, todayISO } from "@/lib/dates";
import { fmtMoney } from "@/lib/money";
import { buildReconciliation } from "@/lib/reconciliation";
import { Badge, Cols, Dash, EmptyState, TableCard } from "@/components/ui";
import { ErrorNotice, base, first, requireEntity, type Params, type Search } from "../shared";
import { MisnamedBanks } from "../bank/MisnamedBanks";
import { ConnectedBanks } from "../bank/ConnectedBanks";
import { linkChartBanks } from "@/lib/bank-accounts";

export const dynamic = "force-dynamic";

/** One line per bank account: where its reconciliation stands for the latest statement month. */
export default async function ReconciliationIndex({ params, searchParams }: { params: Params; searchParams: Search }) {
  const user = await requireUser();
  const { entityId } = await params;
  const sp = await searchParams;
  const entity = await requireEntity(entityId);
  const [banks, transactions, entries] = await Promise.all([
    db.list("bank_accounts", { where: { entityId } }),
    db.list("bank_transactions", { where: { entityId } }),
    db.list("journal_entries", { where: { entityId, status: "posted" } }),
  ]);
  const b = base(entityId);
  // Bank and cash accounts that were already in the chart (a QuickBooks migration) take their place here by themselves.
  const connected = can(user, "books:write") ? await linkChartBanks(entityId, { banks, entries, baseCurrency: entity.baseCurrency }) : [];
  banks.push(...connected);
  const rows = banks.filter((x) => x.active).sort((x, y) => x.name.localeCompare(y.name)).map((bank) => {
    const txs = transactions.filter((t) => t.bankAccountId === bank.id);
    const lastLine = txs.reduce<string | undefined>((m, t) => (!m || t.date > m ? t.date : m), undefined);
    const period = periodOf(lastLine ?? todayISO());
    const r = buildReconciliation({ bank, transactions: txs, entries, period });
    const signoffs = [...(bank.reconciliations ?? [])].sort((x, y) => y.period.localeCompare(x.period));
    return { bank, period, r, last: signoffs[0], lines: txs.length };
  });
  return (
    <div className="space-y-4 pb-8">
      <ErrorNotice error={first(sp.error)} ok={first(sp.ok)} />
      <ConnectedBanks banks={connected} />
      <MisnamedBanks entityId={entityId} writable={can(user, "books:write")} backTo={`${b}/reconciliation`} banks={rows.map((x) => ({ id: x.bank.id, name: x.bank.name, currency: x.bank.currency, lines: x.lines }))} />
      <p className="text-sm text-ink-500">Every month, each bank account's statement closing balance is reconciled with the books: import the statement (PDF e-statement, Excel or CSV), match its lines to invoices, bills or journals, list the ledger entries that have not reached the bank yet, and sign the month off.</p>
      {rows.length === 0 ? <EmptyState title="No bank account yet" hint="Add the bank accounts on the Bank tab, then import their statements." action={<Link href={`${b}/bank`} className="btn-primary">Bank accounts</Link>} /> : (
        <TableCard>
          <table className="table table-data min-w-[1000px]">
            <Cols widths={[undefined, 56, 150, 150, 160, 100, 150, 160]} />
            <thead><tr><th>Account</th><th>Ccy</th><th className="num">Statement balance</th><th className="num">Books balance</th><th className="num">Difference</th><th className="num">Unbooked</th><th>Last sign-off</th><th></th></tr></thead>
            <tbody>
              {rows.map(({ bank, period, r, last, lines }) => (
                <tr key={bank.id}>
                  <td><Link href={`${b}/bank/${bank.id}/reconcile?period=${period}`} className="cell-primary" title={bank.name}>{bank.name}</Link><span className="cell-sub">{[bank.bankName, bank.accountNumber].filter(Boolean).join(" · ")}{lines ? ` · ${lines} statement lines` : " · no statement imported"}</span></td>
                  <td className="text-xs">{bank.currency}</td>
                  <td className="num">{r.statementBalance === null ? <Dash /> : <><span className="money">{fmtMoney(r.statementBalance, bank.currency)}</span><span className="cell-sub">{fmtDate(r.lastStatementDate)}</span></>}</td>
                  <td className="num"><span className="money">{fmtMoney(r.ledgerBalance, bank.currency)}</span><span className="cell-sub" title={r.ledgerUnknown > 0 ? `${r.ledgerUnknown} entries are in rupiah only and are not counted: set the opening balance in ${bank.currency} under Edit account details of the account` : undefined}>{r.ledgerUnknown > 0 ? `≈ history in rupiah not counted` : periodLabel(period)}</span></td>
                  <td className="num">{r.difference === null ? <Badge tone="slate">no statement balance</Badge> : r.balanced ? <Badge tone="green">balanced</Badge> : <span className="money text-red-700">{fmtMoney(r.difference, bank.currency)}</span>}</td>
                  <td className="num">{r.unbookedStatement.length ? <Badge tone="amber">{r.unbookedStatement.length}</Badge> : <span className="text-ink-500">0</span>}</td>
                  <td>{last ? <><span className="cell text-xs">{periodLabel(last.period)}</span><span className="cell-sub">{fmtDate(last.at.slice(0, 10))}{last.byName ? ` · ${last.byName}` : ""}</span></> : <span className="text-xs text-ink-500">never</span>}</td>
                  <td className="whitespace-nowrap text-right text-xs"><Link href={`${b}/bank/${bank.id}/import`} className="text-brand-600 hover:underline">Import</Link><span className="mx-2 text-slate-300">·</span><Link href={`${b}/bank/${bank.id}/reconcile?period=${period}`} className="btn-secondary !px-2 !py-1 text-xs">Reconcile</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableCard>
      )}
    </div>
  );
}
