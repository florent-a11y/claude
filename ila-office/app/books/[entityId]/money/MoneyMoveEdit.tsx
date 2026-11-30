import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { requirePermission } from "@/lib/auth";
import { db } from "@/lib/db";
import { entityAccounts } from "@/lib/books";
import { fmtDate, periodOf, todayISO } from "@/lib/dates";
import { fmtMoney } from "@/lib/money";
import { isMoneyMove, moneyMoveKindOf, type MoneyMoveKind } from "@/lib/money-moves";
import { Notice } from "@/components/ui";
import { ErrorNotice, first, requireEntity, type Search } from "../shared";
import { MONEY_MOVE_META, counterAccountOptions, moneyMoveBase, withholdingLineOptions } from "./shared";
import { MoneyMoveForm } from "./MoneyMoveForm";

/**
 * "Edit expense" / "Edit deposit": the posted entry in the same form that recorded it. Saving rewrites the payment
 * and its journal entry in place (lib/money-moves.ts `updateMoneyMove`); the journal keeps its number and its
 * previous version. A void entry, or one in a locked period, goes back to its page instead.
 */
export async function MoneyMoveEditPage({ kind, action, params, searchParams }: {
  kind: MoneyMoveKind;
  action: (entityId: string, paymentId: string, fd: FormData) => Promise<void>;
  params: Promise<{ entityId: string; paymentId: string }>;
  searchParams: Search;
}) {
  await requirePermission("books:write");
  const { entityId, paymentId } = await params;
  const sp = await searchParams;
  await requireEntity(entityId);
  const p = await db.get("payments", paymentId);
  if (!p || p.entityId !== entityId || !isMoneyMove(p) || moneyMoveKindOf(p) !== kind) notFound();
  const meta = MONEY_MOVE_META[kind];
  const here = `${moneyMoveBase(entityId, kind)}/${p.id}`;
  const [accounts, banksAll, journal, lock, matched] = await Promise.all([
    entityAccounts(entityId),
    db.list("bank_accounts", { where: { entityId }, orderBy: "name" }),
    p.journalId ? db.get("journal_entries", p.journalId) : Promise.resolve(null),
    db.get("periods", `${entityId}:${periodOf(p.date)}`),
    p.journalId ? db.list("bank_transactions", { where: { entityId, status: "matched", matchedJournalId: p.journalId } }) : Promise.resolve([]),
  ]);
  if (p.status === "void" || journal?.status !== "posted" || lock?.locked) redirect(here);
  // The entry's own bank account and accounts stay on offer even when they were deactivated since.
  const banks = banksAll.filter((x) => x.active || x.id === p.bankAccountId).map(({ id, name, currency, accountId }) => ({ id, name, currency, accountId }));
  const used = new Set((p.lines ?? []).map((l) => l.accountId));
  const options = counterAccountOptions(accounts.map((a) => (used.has(a.id) ? { ...a, active: true } : a)), kind);
  const bank = banksAll.find((x) => x.id === p.bankAccountId);
  const statementAmount = matched.length > 0 ? matched.reduce((s, t) => s + Math.abs(t.amount), 0) : undefined;
  const settled = bank?.reconciledThrough && p.date <= bank.reconciledThrough ? bank.reconciledThrough : undefined;
  return (
    <div className="space-y-4 pb-8">
      <ErrorNotice error={first(sp.error)} />
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">Edit {meta.label.toLowerCase()} {journal.number}</h2>
        <Link href={here} className="text-xs text-brand-600 underline">Back to the {meta.label.toLowerCase()}</Link>
      </div>
      <Notice tone="blue">
        Saving rewrites {journal.number} with the same number; the version it replaces stays on the journal entry under Revisions, and the change is in the audit trail.
        {statementAmount !== undefined && <> A bank statement line of {fmtMoney(statementAmount, p.currency)} is matched to it, so the bank account and the net amount cannot change here.</>}
        {settled && <> The reconciliation of {bank?.name} is signed off through {fmtDate(settled)}: the bank account, the date and the net amount stay as they are until that sign-off is undone under Bank, Reconcile.</>}
      </Notice>
      <MoneyMoveForm kind={kind} action={action.bind(null, entityId, p.id)} banks={banks} accounts={options} defaultDate={todayISO()}
        withholding={kind === "expense" ? withholdingLineOptions(accounts) : undefined}
        initial={{ bankAccountId: p.bankAccountId, date: p.date, method: p.method, payee: p.payee, memo: p.memo ?? "", reference: p.reference, fxRate: p.fxRate, lines: p.lines ?? [], statementAmount }} />
      <p className="text-xs text-ink-500">{meta.hint}</p>
    </div>
  );
}
