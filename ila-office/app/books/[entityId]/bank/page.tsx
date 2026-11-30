import Link from "next/link";
import { requireUser, can } from "@/lib/auth";
import { db } from "@/lib/db";
import { accountBalances, naturalBalance } from "@/lib/balances";
import { entityAccounts, entityEntries } from "@/lib/books";
import { todayISO, fmtDate } from "@/lib/dates";
import { currencyOptions, fmtMoney } from "@/lib/money";
import { Card, Field, Select, Money, EmptyState, Badge, Cols, Dash, TableCard } from "@/components/ui";
import { SubmitButton } from "@/components/client";
import { AccountPicker } from "@/components/AccountPicker";
import { MoneyInput } from "@/components/MoneyInput";
import { ErrorNotice, base, first, requireEntity, type Params, type Search } from "../shared";
import { createBankAccountAction, transferAction } from "./actions";
import { FxRateField } from "@/components/FxRateField";
import { CurrencyFromName } from "@/components/CurrencyFromName";
import { MisnamedBanks } from "./MisnamedBanks";
import { ConnectedBanks } from "./ConnectedBanks";
import { linkChartBanks } from "@/lib/bank-accounts";

export const dynamic = "force-dynamic";

export default async function Bank({ params, searchParams }: { params: Params; searchParams: Search }) {
  const user = await requireUser();
  const { entityId } = await params;
  const sp = await searchParams;
  const entity = await requireEntity(entityId);
  const [banks, accounts, entries, txs] = await Promise.all([db.list("bank_accounts", { where: { entityId }, orderBy: "name" }), entityAccounts(entityId), entityEntries(entityId), db.list("bank_transactions", { where: { entityId } })]);
  const bal = accountBalances(entries);
  const writable = can(user, "books:write");
  // Bank and cash accounts that were already in the chart (a QuickBooks migration) take their place here by themselves.
  const connected = writable ? await linkChartBanks(entityId, { accounts, banks, entries, baseCurrency: entity.baseCurrency }) : [];
  if (connected.length > 0) { banks.push(...connected); banks.sort((x, y) => x.name.localeCompare(y.name)); }
  const b = base(entityId);
  // Unused bank/cash GL accounts, plus a pseudo entry the action understands as "create a new GL account".
  const glOptions = [
    ...accounts.filter((a) => a.active && (a.subtype === "bank" || a.subtype === "cash") && !banks.some((x) => x.accountId === a.id)).map((a) => ({ id: a.id, code: a.code, name: a.name })),
    { id: "__new__", code: "NEW", name: "+ Create a new GL account" },
  ];
  // Decimals for the "amount received" box of a transfer: it only matters for a foreign-currency destination, and any non-IDR currency gives two.
  const fxCurrency = banks.find((x) => x.active && x.currency !== "IDR")?.currency ?? "USD";
  const rows = banks.map((bk) => {
    const gl = accounts.find((a) => a.id === bk.accountId);
    const mine = txs.filter((t) => t.bankAccountId === bk.id);
    const last = mine.reduce<typeof mine[number] | undefined>((m, t) => (!m || t.date > m.date ? t : m), undefined);
    return { bk, gl, balance: gl ? naturalBalance(gl, bal.get(gl.id)) : 0, unmatched: mine.filter((t) => t.status === "unmatched").length, count: mine.length, last };
  });
  return (
    <div className="space-y-4 pb-8">
      <ErrorNotice error={first(sp.error)} ok={first(sp.ok)} />
      <ConnectedBanks banks={connected} />
      <MisnamedBanks entityId={entityId} writable={writable} backTo={`${b}/bank`} banks={rows.filter((r) => r.bk.active).map((r) => ({ id: r.bk.id, name: r.bk.name, currency: r.bk.currency, lines: r.count }))} />
      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <div className="min-w-0 space-y-4">
          {rows.length === 0 ? <EmptyState title="No bank account yet" hint="Add the entity's bank and cash accounts, then import statements (OCBC, Mandiri, BNI, Aspire CSV) to reconcile." /> : (
            <TableCard>
              <table className="table table-data min-w-[740px]">
                <Cols widths={[undefined, 104, 136, 100, 116, 140]} />
                <thead><tr><th>Account</th><th>GL</th><th className="num">GL balance (IDR)</th><th className="num">Unmatched</th><th>Last line</th><th></th></tr></thead>
                <tbody>
                  {rows.map(({ bk, gl, balance, unmatched, count, last }) => {
                    const meta = [bk.bankName, bk.accountNumber, bk.currency].filter(Boolean).join(" · ");
                    return (
                      <tr key={bk.id} className={bk.active ? "" : "row-muted"}>
                        <td>
                          <Link href={`${b}/bank/${bk.id}`} className={bk.active ? "cell-primary" : "cell font-medium"} title={bk.name}>{bk.name}</Link>
                          <span className="cell-sub" title={meta}>{meta}</span>
                        </td>
                        <td>{gl ? <><span className="cell font-mono text-xs" title={`${gl.code} ${gl.name}`}>{gl.code}</span><span className="cell-sub" title={gl.name}>{gl.name}</span></> : <Dash />}</td>
                        <td className="num"><Money amount={balance} className="money" /></td>
                        <td className="num">
                          {unmatched > 0 ? <Badge tone="amber">{unmatched}</Badge> : <Dash />}
                          <span className="cell-sub">{count} line{count === 1 ? "" : "s"}</span>
                        </td>
                        <td>{last ? <><span className="cell" title={fmtDate(last.date)}>{fmtDate(last.date)}</span>{last.balance !== undefined && <span className="cell-sub" title={`Statement balance ${fmtMoney(last.balance, bk.currency)}`}>{fmtMoney(last.balance, bk.currency)}</span>}</> : <Dash />}</td>
                        <td className="whitespace-nowrap text-right text-xs"><Link href={`${b}/bank/${bk.id}/import`} className="text-brand-600 underline" title="Import a bank statement (CSV / XLS)">Import</Link> · <Link href={`${b}/bank/${bk.id}?status=unmatched`} className="text-brand-600 underline">Reconcile</Link></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableCard>
          )}
          {writable && banks.filter((x) => x.active).length >= 2 && (
            <Card title="Transfer between accounts">
              <form action={transferAction.bind(null, entityId)} className="grid gap-3 md:grid-cols-3">
                <Field label="From"><Select name="fromBankAccountId" options={banks.filter((x) => x.active).map((x) => ({ value: x.id, label: `${x.name} (${x.currency})` }))} /></Field>
                <Field label="To"><Select name="toBankAccountId" defaultValue={banks.filter((x) => x.active)[1]?.id} options={banks.filter((x) => x.active).map((x) => ({ value: x.id, label: `${x.name} (${x.currency})` }))} /></Field>
                <Field label="Date"><input name="date" type="date" defaultValue={todayISO()} className="input" required /></Field>
                <Field label="Amount sent"><MoneyInput name="amount" currencyField="currency" required /></Field>
                <Field label="Currency of amount"><Select name="currency" defaultValue="IDR" options={currencyOptions()} /></Field>
                <Field label="FX rate (IDR per unit, non-IDR)"><FxRateField name="fxRate" currencyField="currency" dateField="date" /></Field>
                <Field label="IDR received (optional, cross-currency)" hint="Leave blank when both sides are the same currency."><MoneyInput name="toAmountIDR" currency="IDR" placeholder="" /></Field>
                <Field label="Amount received (destination currency)" hint="Only when the destination account is in another currency than the amount sent."><MoneyInput name="toAmount" currency={fxCurrency} placeholder="" /></Field>
                <Field label="Bank fee (IDR)"><MoneyInput name="feeIDR" currency="IDR" /></Field>
                <Field label="Reference"><input name="reference" className="input" /></Field>
                <div className="md:col-span-3"><SubmitButton>Post transfer</SubmitButton></div>
              </form>
            </Card>
          )}
        </div>
        {writable && (
          <Card title="Add bank or cash account" className="h-fit">
            <form action={createBankAccountAction.bind(null, entityId)} className="space-y-3">
              <Field label="Name"><input name="name" className="input" required placeholder="OCBC IDR operating" /></Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Bank"><input name="bankName" className="input" placeholder="OCBC / Mandiri / BNI / Aspire / Aspire" /></Field>
                <Field label="Account number"><input name="accountNumber" className="input" /></Field>
                <Field label="Currency" hint="The currency the bank keeps the account in: USD for a USD account."><Select name="currency" defaultValue="IDR" options={currencyOptions()} /></Field>
                <Field label="Opening date"><input name="openingDate" type="date" className="input" /></Field>
                <Field label="Opening balance" hint="Statement balance at the opening date." className="col-span-2"><MoneyInput name="openingBalance" currencyField="currency" allowNegative placeholder="" /></Field>
                {/* "OCBC - USD" selects USD: an account saved in the default currency by mistake takes no USD statement line. */}
                <CurrencyFromName className="col-span-2 -mt-1 text-xs" />
              </div>
              <Field label="GL account" hint="Type to search an unused bank/cash account, or choose “Create a new GL account”."><AccountPicker name="accountId" accounts={glOptions} defaultValue={glOptions[0].id} required /></Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="New GL code" hint="Only when creating a new GL account."><input name="newCode" className="input" placeholder="1-1120" pattern="\d-\d{4}" /></Field>
                <Field label="New GL subtype"><Select name="newSubtype" defaultValue="bank" options={["bank", "cash"]} /></Field>
              </div>
              <SubmitButton>Add account</SubmitButton>
              <p className="text-xs text-ink-500">Opening balances are posted with a manual journal (Dr bank / Cr opening balance equity or retained earnings).</p>
            </form>
          </Card>
        )}
      </div>
    </div>
  );
}
