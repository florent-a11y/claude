/**
 * The tools a program holding an API key can call (lib/api-keys.ts): one list, served three ways so a bot built on
 * xAI's API (Grok) can use it without anything being written twice:
 *   - GET  /api/bot/tools            the definitions, in the form function calling expects (name, description, JSON Schema);
 *   - POST /api/bot/tools/<name>     runs one tool with the arguments the model produced;
 *   - POST /api/bot/mcp              the same tools over the Model Context Protocol, for a "remote MCP" tool entry.
 * A key sees and can call only the tools of the permissions it was created with (send, read, clients, reconcile,
 * admin).
 *
 * Reading is wide on purpose (the team asked for a bot that reads like a user): the records and reports of every
 * company. Three things are never readable, whatever the key: users, settings (they hold the sealed mailbox password
 * and the key hashes) and any field that looks like a secret. Files are not served either.
 *
 * Changing follows the permission. `clients` creates a client; `reconcile` books a bank statement line to an account
 * or matches it to an invoice or a bill. `admin` adds the bookkeeping an administrator does by hand: invoices and
 * bills (draft, post, void), payments on them, expenses and deposits, journal entries, undoing a match, and signing a
 * month's reconciliation off. Every tool goes through the same services as the pages, so the same rules hold: a
 * locked period refuses, an entry must balance, a paid invoice is not voided before its receipts.
 *
 * What no key reaches: users and their sign-in, API keys, the mailbox connection, deleting a company or its books,
 * imports, period locks. Every change is counted against the key's hourly limit and written in the audit trail under
 * its name.
 */
import { z } from "zod";
import { db } from "./db";
import { ApiLimitError, BOT_SCOPE_LABELS, countWrite, hasScope, scopesOf, type ApiKey, type BotScope } from "./api-keys";
import { linkChartBanks } from "./bank-accounts";
import { allocateBankLines, suggestForBank } from "./bank-allocate-services";
import { BotError, botListInvoices, botListReceipts, botSendInvoice, botSendReceipt } from "./bot-api";
import { afterJournalVoided, autoRegisterAssets, registerNote } from "./asset-auto";
import { BooksError, createBankAccount, createBill, createInvoice, entityAccounts, entityEntries, matchBankTransaction, postBill, postInvoice, recordDisbursement, recordReceipt, setBankTransactionStatus, unmatchBankTransaction, voidBill, voidInvoice, voidPayment } from "./books";
import { ClientError, createClient } from "./clients";
import { periodOf, todayISO } from "./dates";
import { getFxRate } from "./fx";
import { balanceSheet, billOutstanding, invoiceOutstanding, profitAndLoss, trialBalance } from "./ledger";
import { roundMoney } from "./money";
import { isMoneyMove, recordMoneyMove } from "./money-moves";
import { PostingError, editProblem, postJournal, voidJournal } from "./posting";
import { buildReconciliation } from "./reconciliation";
import { signOffReconciliation } from "./reconciliation-services";
import { fullName } from "./util";
import { ENTITY_TYPES, type Account, type BankAccount, type Bill, type Entity, type Invoice, type JournalLine, type Table } from "./types";

type Key = Pick<ApiKey, "id" | "label" | "anyRecipient" | "scopes">;

export interface BotTool<I = unknown> {
  name: string; description: string;
  /** The key needs one of these permissions. */ scopes: BotScope[];
  /** Changes something: counted against the key's hourly limit. */ write?: boolean;
  /** Undoes or cancels something already in the books. */ destructive?: boolean;
  input: z.ZodType<I>;
  run: (key: Key, input: I) => Promise<unknown>;
}
const tool = <I>(t: BotTool<I>): BotTool<I> => t;

// ---------- Finding what the model names ----------

const lower = (s: string | undefined) => (s ?? "").trim().toLowerCase();

/** The one company (set of books) a name or id points at. */
async function oneEntity(ref: string): Promise<Entity> {
  const wanted = lower(ref);
  if (!wanted) throw new BotError(`Say which company: its name or id (see list_companies).`);
  const all = await db.list("entities");
  const exact = all.filter((e) => e.id === ref || lower(e.name) === wanted || lower(e.legalName) === wanted);
  const found = exact.length ? exact : all.filter((e) => lower(e.name).includes(wanted) || lower(e.legalName).includes(wanted));
  if (found.length === 0) throw new BotError(`No company "${ref}" has books in ILA Office (see list_companies).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several companies: ${found.map((e) => e.name).join(", ")}. Give the full name or the id.`, 409);
  return found[0];
}

/**
 * Bank and cash accounts that exist only in the chart (a QuickBooks migration, an account added by hand) get their
 * bank record when a bookkeeper opens the Bank page (lib/bank-accounts.ts). A key that books does the same, so the
 * assistant sees every account without a person opening the page first. A key that only reads changes nothing.
 */
async function linkBanks(key: Key, entity: Entity): Promise<void> {
  if (hasScope(key, "reconcile")) await linkChartBanks(entity.id, { baseCurrency: entity.baseCurrency });
}

async function oneBank(key: Key, entity: Entity, ref: string): Promise<BankAccount> {
  const wanted = lower(ref);
  if (!wanted) throw new BotError(`Say which bank account: its name or id (see bank_accounts).`);
  const find = async () => {
    const all = (await db.list("bank_accounts", { where: { entityId: entity.id } })).filter((b) => b.active);
    const exact = all.filter((b) => b.id === ref || lower(b.name) === wanted);
    return exact.length ? exact : all.filter((b) => lower(b.name).includes(wanted));
  };
  let found = await find();
  // Not there: it may exist in the chart only.
  if (found.length === 0 && hasScope(key, "reconcile")) { await linkBanks(key, entity); found = await find(); }
  if (found.length === 0) throw new BotError(`${entity.name} has no bank account "${ref}" (see bank_accounts).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several bank accounts: ${found.map((b) => b.name).join(", ")}.`, 409);
  return found[0];
}

/** The account of a company's chart a code, an id or an exact name points at. Inactive accounts are refused. */
function oneAccount(entity: Entity, accounts: Account[], ref: string): Account {
  const wanted = lower(ref);
  const exact = accounts.filter((a) => a.id === ref || lower(a.code) === wanted);
  const found = exact.length ? exact : accounts.filter((a) => lower(a.name) === wanted);
  if (found.length === 0) throw new BotError(`No account "${ref}" in the chart of ${entity.name}. Give its code (see search_records with kind accounts).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several accounts: ${found.map((a) => `${a.code} ${a.name}`).join(", ")}. Give the code.`, 409);
  if (!found[0].active) throw new BotError(`Account ${found[0].code} ${found[0].name} is inactive.`, 409);
  return found[0];
}

async function oneInvoice(entity: Entity, ref: string): Promise<Invoice> {
  const wanted = lower(ref);
  const found = await db.list("invoices", { where: (x) => x.entityId === entity.id && (x.id === ref || lower(x.number) === wanted) });
  if (found.length !== 1) throw new BotError(`No invoice ${ref} in ${entity.name} (see list_invoices).`, 404);
  return found[0];
}

async function oneBill(entity: Entity, ref: string): Promise<Bill> {
  const wanted = lower(ref);
  const mine = await db.list("bills", { where: { entityId: entity.id } });
  const exact = mine.filter((x) => x.id === ref || lower(x.number) === wanted);
  const found = exact.length ? exact : mine.filter((x) => x.status !== "void" && lower(x.vendorInvoiceNumber) === wanted);
  if (found.length === 0) throw new BotError(`No bill ${ref} in ${entity.name} (see search_records with kind bills).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several bills: ${found.map((x) => x.number).join(", ")}. Give the bill number.`, 409);
  return found[0];
}

/** IDR per 1 unit of a currency on a date: as given, else Bank Indonesia's rate. */
async function rateOn(currency: string, date: string, given?: number): Promise<number> {
  if (currency === "IDR") return 1;
  if (given && given > 0) return given;
  const rate = (await getFxRate(currency, date).catch(() => null))?.rate.mid;
  if (!rate) throw new BotError(`No Bank Indonesia rate could be read for ${currency} on ${date}: give \`fxRate\` (IDR per 1 ${currency}).`, 422);
  return rate;
}

/** The customer of an invoice: a client or a person of the directory when the name or id is one, otherwise as given. */
async function customerOf(ref: string, extra: { email?: string; npwp?: string; address?: string }): Promise<Invoice["customer"]> {
  const wanted = lower(ref);
  const companies = await db.list("companies", { where: (c) => c.id === ref || lower(c.name) === wanted });
  if (companies.length === 1) return { type: "company", id: companies[0].id, name: companies[0].name, email: extra.email, npwp: extra.npwp ?? companies[0].npwp, address: extra.address ?? companies[0].address };
  const contacts = await db.list("contacts", { where: (c) => c.id === ref || lower(fullName(c)) === wanted });
  if (contacts.length === 1) return { type: "contact", id: contacts[0].id, name: fullName(contacts[0]), email: extra.email, npwp: extra.npwp, address: extra.address };
  return { type: "other", name: ref.replace(/\s+/g, " ").trim(), email: extra.email, npwp: extra.npwp, address: extra.address };
}

async function vendorOf(ref: string, npwp?: string): Promise<Bill["vendor"]> {
  const wanted = lower(ref);
  const vendors = await db.list("vendors", { where: (v) => v.id === ref || lower(v.name) === wanted });
  if (vendors.length === 1) return { type: "vendor", id: vendors[0].id, name: vendors[0].name, npwp: npwp ?? vendors[0].npwp };
  return { type: "other", name: ref.replace(/\s+/g, " ").trim(), npwp };
}

// ---------- Reading ----------

/** What `search_records` and `get_record` may read. `scoped`: the rows belong to one company's books. */
const READABLE = {
  clients: { table: "companies", scoped: false, what: "client companies of the directory (name, legal form, NPWP, status, recurring engagements)" },
  contacts: { table: "contacts", scoped: false, what: "people of the directory" },
  vendors: { table: "vendors", scoped: false, what: "suppliers and agents" },
  services: { table: "services", scoped: false, what: "the price list" },
  activities: { table: "activities", scoped: false, what: "the timeline: notes, emails sent, status changes" },
  accounts: { table: "accounts", scoped: true, what: "chart of accounts" },
  journal_entries: { table: "journal_entries", scoped: true, what: "journal entries with their lines" },
  invoices: { table: "invoices", scoped: true, what: "sales invoices" },
  bills: { table: "bills", scoped: true, what: "purchase bills" },
  payments: { table: "payments", scoped: true, what: "receipts, bill payments, expenses, deposits and transfers" },
  bank_accounts: { table: "bank_accounts", scoped: true, what: "bank and cash accounts" },
  bank_transactions: { table: "bank_transactions", scoped: true, what: "imported bank statement lines" },
  fixed_assets: { table: "fixed_assets", scoped: true, what: "fixed asset register" },
  employees: { table: "employees", scoped: true, what: "employees" },
  payroll_runs: { table: "payroll_runs", scoped: true, what: "payroll runs" },
  withholding_slips: { table: "withholding_slips", scoped: true, what: "withholding tax slips (bukti potong)" },
  vat_transactions: { table: "vat_transactions", scoped: true, what: "VAT (PPN) register" },
  tax_obligations: { table: "tax_obligations", scoped: true, what: "tax calendar: filings and their status" },
  recurring_templates: { table: "recurring_templates", scoped: true, what: "recurring documents" },
  periods: { table: "periods", scoped: true, what: "period locks" },
} as const satisfies Record<string, { table: Table; scoped: boolean; what: string }>;
type Readable = keyof typeof READABLE;
const READABLE_NAMES = Object.keys(READABLE) as [Readable, ...Readable[]];

const SECRET = /password|secret|token|hash/i;
/** A copy without anything that looks like a secret, and with chart accounts inside reports reduced to code and name. */
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (!value || typeof value !== "object") return value;
  const o = value as Record<string, unknown>;
  if (typeof o.code === "string" && typeof o.normalBalance === "string") return { id: o.id, code: o.code, name: o.name, type: o.type };
  return Object.fromEntries(Object.entries(o).filter(([k]) => !SECRET.test(k)).map(([k, v]) => [k, scrub(v)]));
}

type Row = Record<string, unknown> & { id: string };
const dateOf = (r: Row): string => String(r.date ?? r.at ?? r.reportDue ?? r.period ?? r.createdAt ?? "").slice(0, 10);

async function rowsOf(name: Readable, company?: string): Promise<Row[]> {
  const spec = READABLE[name];
  const entity = company ? await oneEntity(company) : undefined;
  const rows = (await db.list(spec.table)) as unknown as Row[];
  if (!entity) return rows;
  return rows.filter((r) => r.entityId === entity.id);
}

// ---------- The tools ----------

const company = z.string().min(1).max(200).describe("Company name or id, as given by list_companies.");
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date, YYYY-MM-DD.");
const limit = z.number().int().min(1).max(200).optional().describe("How many to return (25 by default, 200 at most).");

export const BOT_TOOLS: BotTool<never>[] = [
  tool({
    name: "list_companies", scopes: ["read", "reconcile", "send"],
    description: "The companies whose books ILA Office keeps, with their id, legal form and base currency. Other tools take one of these names or ids as `company`.",
    input: z.object({ search: z.string().max(100).optional().describe("Part of the name.") }),
    run: async (_key, i) => ({ companies: (await db.list("entities", { orderBy: "name" })).filter((e) => !i.search || lower(e.name).includes(lower(i.search)) || lower(e.legalName).includes(lower(i.search))).map((e) => ({ id: e.id, name: e.name, legalName: e.legalName, legalForm: e.type, baseCurrency: e.baseCurrency, status: e.status, ilaOwnBooks: e.isOwn, vatRegistered: e.tax?.pkp })) }),
  }),
  tool({
    name: "search_records", scopes: ["read"],
    description: `Reads records of one kind, newest first. Kinds: ${READABLE_NAMES.map((n) => `${n} (${READABLE[n].what})`).join("; ")}. Kinds from accounts onward belong to one company's books: give \`company\` unless every company is wanted.`,
    input: z.object({
      kind: z.enum(READABLE_NAMES), company: company.optional(), search: z.string().max(200).optional().describe("Text to find anywhere in the record: a name, a number, a description."),
      from: day.optional(), to: day.optional(), status: z.string().max(40).optional().describe("Exact status, e.g. sent, paid, draft, posted, unmatched."),
      limit, offset: z.number().int().min(0).optional(), fields: z.array(z.string().max(60)).max(40).optional().describe("Only these fields of each record (the id is always given)."),
    }),
    run: async (_key, i) => {
      const needle = lower(i.search);
      let rows = (await rowsOf(i.kind, i.company)).filter((r) => (!i.status || r.status === i.status) && (!i.from || dateOf(r) >= i.from) && (!i.to || dateOf(r) <= i.to));
      if (needle) rows = rows.filter((r) => JSON.stringify(scrub(r)).toLowerCase().includes(needle));
      rows.sort((a, b) => dateOf(b).localeCompare(dateOf(a)) || String(a.number ?? a.code ?? a.name ?? "").localeCompare(String(b.number ?? b.code ?? b.name ?? "")));
      const offset = i.offset ?? 0, page = rows.slice(offset, offset + (i.limit ?? 25));
      const pick = (r: Row) => (i.fields?.length ? Object.fromEntries([["id", r.id], ...i.fields.filter((f) => f in r).map((f) => [f, r[f]])]) : r);
      return { kind: i.kind, total: rows.length, offset, returned: page.length, records: page.map((r) => scrub(pick(r))) };
    },
  }),
  tool({
    name: "get_record", scopes: ["read"],
    description: "One record in full, by its kind and id (as returned by search_records).",
    input: z.object({ kind: z.enum(READABLE_NAMES), id: z.string().min(1).max(120) }),
    run: async (_key, i) => {
      const r = await db.get(READABLE[i.kind].table, i.id);
      if (!r) throw new BotError(`No ${i.kind} record ${i.id}.`, 404);
      return { kind: i.kind, record: scrub(r) };
    },
  }),
  tool({
    name: "trial_balance", scopes: ["read"],
    description: "The balance of every account of one company at a date (today by default), in IDR: debit or credit per account, and whether the books balance.",
    input: z.object({ company, date: day.optional() }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const tb = trialBalance(await entityAccounts(e.id), await entityEntries(e.id), i.date ?? todayISO());
      return { company: e.name, asOf: tb.asOf, currency: "IDR", balanced: tb.balanced, totalDebit: tb.totalDebit, totalCredit: tb.totalCredit, accounts: tb.rows.map((r) => ({ code: r.account.code, name: r.account.name, type: r.account.type, debit: r.debit, credit: r.credit })) };
    },
  }),
  tool({
    name: "profit_and_loss", scopes: ["read"],
    description: "Profit and loss of one company between two dates, in IDR: revenue, cost of sales, operating expenses, other income and expenses, tax, net profit, with the accounts of each section.",
    input: z.object({ company, from: day, to: day }),
    run: async (_key, i) => { const e = await oneEntity(i.company); return { company: e.name, currency: "IDR", ...(scrub(profitAndLoss(await entityAccounts(e.id), await entityEntries(e.id), { from: i.from, to: i.to })) as object) }; },
  }),
  tool({
    name: "balance_sheet", scopes: ["read"],
    description: "Balance sheet of one company at a date (today by default), in IDR: assets, liabilities and equity with their accounts.",
    input: z.object({ company, date: day.optional() }),
    run: async (_key, i) => { const e = await oneEntity(i.company); return { company: e.name, currency: "IDR", ...(scrub(balanceSheet(await entityAccounts(e.id), await entityEntries(e.id), i.date ?? todayISO(), e.fiscalYearStartMonth)) as object) }; },
  }),
  tool({
    name: "bank_accounts", scopes: ["read", "reconcile"],
    description: "The bank and cash accounts of one company with where their reconciliation stands: statement lines not yet matched, statement balance, books balance and the difference for the month of the latest statement line.",
    input: z.object({ company }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      await linkBanks(key, e);
      const [banks, txs, entries, accounts] = await Promise.all([db.list("bank_accounts", { where: { entityId: e.id } }), db.list("bank_transactions", { where: { entityId: e.id } }), entityEntries(e.id), entityAccounts(e.id)]);
      return { company: e.name, bankAccounts: banks.filter((b) => b.active).map((b) => {
        const mine = txs.filter((t) => t.bankAccountId === b.id);
        const last = mine.reduce<string | undefined>((m, t) => (!m || t.date > m ? t.date : m), undefined);
        const period = periodOf(last ?? todayISO());
        const r = buildReconciliation({ bank: b, transactions: mine, entries, period });
        const gl = accounts.find((a) => a.id === b.accountId);
        return { id: b.id, name: b.name, bank: b.bankName, accountNumber: b.accountNumber, currency: b.currency, ledgerAccount: gl ? `${gl.code} ${gl.name}` : undefined, statementLines: mine.length, unmatchedLines: mine.filter((t) => t.status === "unmatched").length, lastStatementDate: last, period, statementBalance: r.statementBalance, booksBalance: r.ledgerBalance, booksBalanceIncomplete: r.ledgerUnknown > 0, difference: r.difference, reconciled: r.balanced, signedOffThrough: b.reconciledThrough };
      }) };
    },
  }),
  tool({
    name: "bank_lines", scopes: ["read", "reconcile"],
    description: "Bank statement lines of one bank account (unmatched by default). Each unmatched line comes with the account of the chart it most likely belongs to (`suggestion`, with the reason) and the open invoices or bills of exactly that amount (`candidates`). Amounts are signed: positive is money in.",
    input: z.object({ company, bankAccount: z.string().min(1).max(200).describe("Bank account name or id, as given by bank_accounts."), status: z.enum(["unmatched", "matched", "excluded"]).optional(), month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("YYYY-MM."), limit }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const bank = await oneBank(key, e, i.bankAccount);
      const status = i.status ?? "unmatched";
      const all = (await db.list("bank_transactions", { where: { entityId: e.id, bankAccountId: bank.id } })).filter((t) => t.status === status && (!i.month || t.date.startsWith(i.month))).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
      const lines = all.slice(0, i.limit ?? 25);
      const { suggestions, accounts } = status === "unmatched" ? await suggestForBank(e.id, bank, lines) : { suggestions: new Map<string, never>(), accounts: [] };
      const [invoices, bills] = status === "unmatched" ? await Promise.all([db.list("invoices", { where: (x) => x.entityId === e.id && (x.status === "sent" || x.status === "partial") && x.currency === bank.currency }), db.list("bills", { where: (x) => x.entityId === e.id && (x.status === "sent" || x.status === "partial") && x.currency === bank.currency })]) : [[], []];
      return { company: e.name, bankAccount: bank.name, currency: bank.currency, status, total: all.length, returned: lines.length, lines: lines.map((t) => {
        const s = suggestions.get(t.id) as { accountId: string; why: string; confidence: string } | undefined;
        const acc = s ? accounts.find((a) => a.id === s.accountId) : undefined;
        const near = (x: number) => Math.abs(x - Math.abs(t.amount)) < 0.005;
        const candidates = t.amount > 0 ? invoices.filter((x) => near(invoiceOutstanding(x))).map((x) => ({ type: "invoice", number: x.number, party: x.customer.name, outstanding: invoiceOutstanding(x), date: x.date })) : bills.filter((x) => near(billOutstanding(x))).map((x) => ({ type: "bill", number: x.number, party: x.vendor.name, outstanding: billOutstanding(x), date: x.date }));
        return { id: t.id, date: t.date, description: t.description, reference: t.reference, amount: t.amount, balance: t.balance, status: t.status, suggestion: s && acc ? { account: acc.code, accountName: acc.name, why: s.why, confidence: s.confidence } : undefined, candidates: status === "unmatched" ? candidates : undefined };
      }) };
    },
  }),
  tool({
    name: "bank_reconciliation", scopes: ["read", "reconcile"],
    description: "The reconciliation statement of one bank account for a month (the month of its latest statement line by default): statement balance, books balance, statement lines not yet in the books, ledger entries not yet on the statement, and the difference left. Once nothing is left, the month is signed off by a person in ILA Office, or with sign_off_reconciliation by a key that works as an administrator.",
    input: z.object({ company, bankAccount: z.string().min(1).max(200), month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("YYYY-MM.") }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const bank = await oneBank(key, e, i.bankAccount);
      const [txs, entries] = await Promise.all([db.list("bank_transactions", { where: { entityId: e.id, bankAccountId: bank.id } }), entityEntries(e.id)]);
      const period = i.month ?? periodOf(txs.reduce<string | undefined>((m, t) => (!m || t.date > m ? t.date : m), undefined) ?? todayISO());
      const r = buildReconciliation({ bank, transactions: txs, entries, period });
      return { company: e.name, bankAccount: bank.name, currency: r.currency, month: r.period, statementBalance: r.statementBalance, booksBalance: r.ledgerBalance, booksBalanceIncomplete: r.ledgerUnknown > 0, notInBooksTotal: r.sumUnbooked, notOnStatementTotal: r.sumUnpresented, difference: r.difference, reconciled: r.balanced, matchedLines: r.matchedCount, statementLinesNotInBooks: r.unbookedStatement.slice(0, 100), ledgerEntriesNotOnStatement: r.unpresentedLedger.slice(0, 100), signedOffThrough: bank.reconciledThrough };
    },
  }),
  tool({
    name: "list_invoices", scopes: ["send", "read"],
    description: "Finds invoices across companies, newest first, by number or customer name, with their total, what is still outstanding, status and whether an email address is on record for the customer.",
    input: z.object({ search: z.string().max(200).optional(), status: z.enum(["draft", "sent", "partial", "paid", "void"]).optional(), company: company.optional(), limit: z.number().int().min(1).max(100).optional() }),
    run: async (_key, i) => ({ invoices: await botListInvoices(i) }),
  }),
  tool({
    name: "list_receipts", scopes: ["send", "read"],
    description: "Finds the payments received on invoices, newest first, with the number of the payment receipt each one has and whether it was sent.",
    input: z.object({ invoice: z.string().max(100).optional().describe("Invoice number or id."), search: z.string().max(200).optional(), company: company.optional(), limit: z.number().int().min(1).max(100).optional() }),
    run: async (_key, i) => ({ receipts: await botListReceipts(i) }),
  }),
  tool({
    name: "send_invoice", scopes: ["send"],
    description: "Emails an invoice to the client with its PDF attached, from ILA's mailbox, to the customer's address on record. A draft or void invoice is not sent. `to`, `cc` and `message` are refused unless the key may choose recipients.",
    input: z.object({ invoice: z.string().min(1).max(100).describe("Invoice number (INV-2026-0007) or id."), company: company.optional(), to: z.string().max(254).optional(), cc: z.array(z.string().max(254)).max(10).optional(), message: z.string().max(5000).optional() }),
    run: (key, i) => botSendInvoice(key, i),
  }),
  tool({
    name: "send_receipt", scopes: ["send"],
    description: "Emails a payment receipt to the client with its PDF attached, to the customer's address on record. A receipt exists once a payment is recorded on the invoice. `to`, `cc` and `message` are refused unless the key may choose recipients.",
    input: z.object({ receipt: z.string().min(1).max(100).describe("Receipt number (RCP-2026-0003) or the payment's id."), company: company.optional(), to: z.string().max(254).optional(), cc: z.array(z.string().max(254)).max(10).optional(), message: z.string().max(5000).optional() }),
    run: (key, i) => botSendReceipt(key, i),
  }),
  tool({
    name: "create_client", scopes: ["clients"], write: true,
    description: "Creates a client company in the directory, with its primary contact when given. A contact entered this way is marked as entered by the key: documents go to its address once a person has confirmed it in ILA Office, unless the key may choose recipients. With `keepBooks` true its set of books is created too (standard chart of accounts, default tax profile), which needs `legalForm`. Refused when a client of that name exists: the answer gives the id of the existing one.",
    input: z.object({
      name: z.string().min(1).max(160), legalForm: z.enum(ENTITY_TYPES).optional().describe("pt_pma (foreign-owned PT), pt_pmdn (local PT), pt_perorangan, cv, hk_ltd, ph_opc, individual, other. Left out: recorded as a prospect."),
      status: z.enum(["lead", "active", "inactive"]).optional(), country: z.string().length(2).optional().describe("Two-letter code; ID by default."), region: z.string().max(60).optional().describe("Bali, Lombok, Jakarta…"),
      npwp: z.string().max(40).optional(), nib: z.string().max(40).optional(), address: z.string().max(400).optional(), notes: z.string().max(5000).optional(), tags: z.array(z.string().max(40)).max(12).optional(),
      contact: z.object({ firstName: z.string().min(1).max(80), lastName: z.string().max(80).optional(), email: z.string().max(254).optional(), phone: z.string().max(40).optional() }).optional(),
      keepBooks: z.boolean().optional(),
    }),
    run: async (key, i) => {
      const made = await createClient(i, { name: `${key.label} (API key)`, apiKey: true });
      return { created: true, client: { id: made.company.id, name: made.company.name, legalForm: made.company.type, status: made.company.status }, contact: made.contact ? { id: made.contact.id, name: `${made.contact.firstName} ${made.contact.lastName}`.trim(), alreadyExisted: !made.contactCreated } : undefined, books: made.books ? { id: made.books.id, name: made.books.name, alreadyExisted: !made.booksCreated } : undefined };
    },
  }),
  tool({
    name: "book_bank_lines", scopes: ["reconcile"], write: true,
    description: "Books unmatched bank statement lines straight to an account of the company's chart (bank charges, interest, a salary, a supplier paid without a bill…): one journal entry per line, dated and worded as the line, and the line is matched to it. Use the `suggestion` of bank_lines when it is right. A line that pays an invoice or a bill is matched with match_bank_line instead. Lines that cannot be booked are reported and left as they are.",
    input: z.object({ company, bankAccount: z.string().min(1).max(200), lines: z.array(z.object({ line: z.string().min(1).max(120).describe("Id of the statement line."), account: z.string().min(1).max(120).describe("Account code (6-2000) or id.") })).min(1).max(100) }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const bank = await oneBank(key, e, i.bankAccount);
      const accounts = await entityAccounts(e.id);
      const failed: Array<{ line: string; message: string }> = [];
      const picks = i.lines.flatMap((l) => {
        const a = accounts.find((x) => x.id === l.account || x.code === l.account.trim());
        if (!a) { failed.push({ line: l.line, message: `No account ${l.account} in the chart of ${e.name}.` }); return []; }
        return [{ txId: l.line, accountId: a.id }];
      });
      const r = await allocateBankLines(e.id, bank.id, picks);
      return { company: e.name, bankAccount: bank.name, booked: r.booked, failed: [...failed, ...r.failed.map((f) => ({ line: f.txId, message: f.message }))] };
    },
  }),
  tool({
    name: "match_bank_line", scopes: ["reconcile"], write: true,
    description: "Matches one unmatched bank statement line to an open invoice (money in) or an open bill (money out): the receipt or the payment is recorded at the line's date and amount, and the document's balance goes down. Give `invoice` or `bill`, by number or id. See the `candidates` of bank_lines.",
    input: z.object({ company, line: z.string().min(1).max(120).describe("Id of the statement line."), invoice: z.string().max(100).optional(), bill: z.string().max(100).optional() }),
    run: async (_key, i) => {
      if (Boolean(i.invoice) === Boolean(i.bill)) throw new BotError("Give either `invoice` or `bill`.");
      const e = await oneEntity(i.company);
      const tx = await db.get("bank_transactions", i.line);
      if (!tx || tx.entityId !== e.id) throw new BotError(`No statement line ${i.line} in ${e.name}.`, 404);
      const ref = lower(i.invoice ?? i.bill);
      const doc = i.invoice
        ? (await db.list("invoices", { where: (x) => x.entityId === e.id && (x.id === i.invoice || lower(x.number) === ref) }))[0]
        : (await db.list("bills", { where: (x) => x.entityId === e.id && (x.id === i.bill || lower(x.number) === ref) }))[0];
      if (!doc) throw new BotError(`No ${i.invoice ? "invoice" : "bill"} ${i.invoice ?? i.bill} in ${e.name}.`, 404);
      const bank = await db.get("bank_accounts", tx.bankAccountId);
      // A foreign-currency document paid into a foreign-currency account takes Bank Indonesia's rate of the line's date.
      const fxRate = bank && bank.currency !== "IDR" && doc.currency !== "IDR" ? (await getFxRate(doc.currency, tx.date).catch(() => null))?.rate.mid : undefined;
      const journal = await matchBankTransaction(e.id, tx.id, { type: i.invoice ? "invoice" : "bill", id: doc.id, fxRate });
      const after = i.invoice ? await db.get("invoices", doc.id) : await db.get("bills", doc.id);
      return { matched: true, company: e.name, line: tx.id, document: doc.number, journalEntry: journal.number, documentStatus: after?.status };
    },
  }),
  tool({
    name: "exclude_bank_line", scopes: ["reconcile"], write: true,
    description: "Sets an unmatched bank statement line aside as not belonging in the books (a duplicate line, a line of another account), or with `restore` true puts an excluded line back among the unmatched ones. A matched line is not excluded.",
    input: z.object({ company, line: z.string().min(1).max(120).describe("Id of the statement line."), restore: z.boolean().optional() }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      await setBankTransactionStatus(e.id, i.line, i.restore ? "unmatched" : "excluded");
      return { company: e.name, line: i.line, status: i.restore ? "unmatched" : "excluded" };
    },
  }),

  // ----- Working like an administrator: the bookkeeping itself -----
  tool({
    name: "create_bank_account", scopes: ["admin"], write: true,
    description: "Adds a bank or cash account to a company's books, so payments can be recorded on it and statements reconciled. Give `account` to use a bank or cash account that already exists in the chart; left out, a new ledger account is created for it. Refused when the company already has a bank account of that name. Look at bank_accounts first: accounts that exist in the chart are usually there already.",
    input: z.object({
      company, name: z.string().min(1).max(120).describe("As the team will read it, e.g. \"BCA IDR 1234567890\"."), currency: z.string().length(3).optional().describe("IDR by default."), kind: z.enum(["bank", "cash"]).optional().describe("bank by default."),
      bankName: z.string().max(80).optional(), accountNumber: z.string().max(40).optional(), account: z.string().max(120).optional().describe("Existing chart account: code or id."),
      openingBalance: z.number().optional().describe("Balance of the account, in its currency, at `openingDate`: the books balance starts from it."), openingDate: day.optional(),
    }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      await linkBanks(key, e);
      const name = i.name.replace(/\s+/g, " ").trim();
      const [accounts, banks] = await Promise.all([entityAccounts(e.id), db.list("bank_accounts", { where: { entityId: e.id } })]);
      const twin = banks.find((b) => lower(b.name) === lower(name));
      if (twin) throw new BotError(`${e.name} already has a bank account named "${twin.name}". Its id is ${twin.id}.`, 409);
      if ((i.openingBalance === undefined) !== (i.openingDate === undefined)) throw new BotError("Give `openingBalance` and `openingDate` together.");
      const kind = i.kind ?? "bank";
      let accountId: string | undefined, newAccount: { code: string; name: string; subtype: "bank" | "cash" } | undefined;
      if (i.account) {
        const gl = oneAccount(e, accounts, i.account);
        const taken = banks.find((b) => b.accountId === gl.id);
        if (taken) throw new BotError(`Account ${gl.code} ${gl.name} is already the ledger account of "${taken.name}".`, 409);
        accountId = gl.id;
      } else {
        // The next free code after the company's bank (1-11xx) or cash (1-10xx) accounts.
        const used = new Set(accounts.map((a) => a.code)), prefix = kind === "bank" ? "1-11" : "1-10";
        const free = Array.from({ length: 99 }, (_, n) => `${prefix}${String(n + 1).padStart(2, "0")}`).filter((c) => !used.has(c));
        const code = free.find((c) => c.endsWith("0")) ?? free[0];
        if (!code) throw new BotError(`No free account code is left under ${prefix}: give \`account\`, an existing chart account.`, 409);
        newAccount = { code, name, subtype: kind };
      }
      const bank = await createBankAccount(e.id, { name, currency: (i.currency ?? "IDR").toUpperCase(), bankName: i.bankName, accountNumber: i.accountNumber, accountId, newAccount, openingBalance: i.openingBalance, openingDate: i.openingDate });
      const gl = (await entityAccounts(e.id)).find((a) => a.id === bank.accountId);
      return { created: true, company: e.name, bankAccount: { id: bank.id, name: bank.name, currency: bank.currency, bank: bank.bankName, accountNumber: bank.accountNumber, ledgerAccount: gl ? `${gl.code} ${gl.name}` : undefined, ledgerAccountCreated: Boolean(newAccount), openingBalance: bank.openingBalance, openingDate: bank.openingDate } };
    },
  }),
  tool({
    name: "create_invoice", scopes: ["admin"], write: true,
    description: "Creates a sales invoice in a company's books: a draft, or with `post` true posted at once (numbered in the ledger, debit receivable, credit revenue, ready to be sent with send_invoice). The customer is a client or a person of the directory when the name or id is one; any other name is printed as given. PPN is added on lines with taxCode ppn when the company is VAT-registered. Amounts are in `currency`.",
    input: z.object({
      company, customer: z.string().min(1).max(200).describe("Name or id of a client or contact in the directory, or the name to print."),
      customerEmail: z.string().max(254).optional().describe("Only for a key that may choose recipients; otherwise the address comes from the directory."), customerNpwp: z.string().max(40).optional(), customerAddress: z.string().max(400).optional(),
      date: day.optional().describe("Invoice date, YYYY-MM-DD (today by default)."), dueDate: day.optional().describe("Left out: the company's payment term."),
      currency: z.string().length(3).optional().describe("IDR by default."), fxRate: z.number().positive().optional().describe("IDR per 1 unit of a foreign currency. Left out: Bank Indonesia's rate of the invoice date."),
      lines: z.array(z.object({ description: z.string().min(1).max(300), qty: z.number().positive().optional().describe("1 by default."), unitPrice: z.number().min(0), account: z.string().min(1).max(120).describe("Revenue account: code (4-1000) or id."), taxCode: z.enum(["none", "ppn", "out_of_scope"]).optional().describe("Left out: ppn for a VAT-registered company, none otherwise.") })).min(1).max(50),
      discount: z.number().min(0).optional(), pricesIncludeTax: z.boolean().optional().describe("The unit prices include PPN."), notes: z.string().max(2000).optional(), post: z.boolean().optional(),
    }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      if (i.customerEmail && !key.anyRecipient) throw new BotError("This key sends to the address on record only, so it cannot put an email address on an invoice. Leave `customerEmail` out: the address of the client's contact in the directory is used.", 403);
      const accounts = await entityAccounts(e.id);
      const date = i.date ?? todayISO(), currency = (i.currency ?? "IDR").toUpperCase();
      const draft = await createInvoice(e.id, {
        customer: await customerOf(i.customer, { email: i.customerEmail?.trim() || undefined, npwp: i.customerNpwp, address: i.customerAddress }), date, dueDate: i.dueDate, currency, fxRate: await rateOn(currency, date, i.fxRate),
        lines: i.lines.map((l) => ({ description: l.description, qty: l.qty ?? 1, unitPrice: l.unitPrice, accountId: oneAccount(e, accounts, l.account).id, taxCode: l.taxCode ?? (e.tax?.pkp ? "ppn" : "none") })),
        discount: i.discount, pricesIncludeTax: i.pricesIncludeTax, notes: i.notes,
      });
      const inv = i.post ? await postInvoice(e.id, draft.id) : draft;
      return { created: true, company: e.name, invoice: { id: inv.id, number: inv.number, status: inv.status, customer: inv.customer.name, customerInDirectory: inv.customer.type !== "other", date: inv.date, dueDate: inv.dueDate, currency: inv.currency, fxRate: inv.fxRate, subtotal: inv.subtotal, discount: inv.discount, ppn: inv.ppnAmount, total: inv.total } };
    },
  }),
  tool({
    name: "post_invoice", scopes: ["admin"], write: true,
    description: "Posts a draft invoice: it enters the ledger (debit receivable, credit revenue and PPN) and can then be sent and paid.",
    input: z.object({ company, invoice: z.string().min(1).max(100).describe("Invoice number or id.") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const inv = await postInvoice(e.id, (await oneInvoice(e, i.invoice)).id);
      return { posted: true, company: e.name, invoice: inv.number, status: inv.status, total: inv.total, currency: inv.currency };
    },
  }),
  tool({
    name: "record_invoice_payment", scopes: ["admin"], write: true,
    description: "Records money received on a posted invoice into a bank or cash account: the invoice's balance goes down and a numbered payment receipt (RCP-…) exists, which send_receipt can email. Left out, the amount is everything still outstanding. When the money shows on an imported bank statement line, use match_bank_line instead so the line is matched too.",
    input: z.object({ company, invoice: z.string().min(1).max(100), bankAccount: z.string().min(1).max(200).describe("Bank account name or id, as given by bank_accounts."), date: day.optional().describe("Date received (today by default)."), amount: z.number().positive().optional().describe("In the invoice's currency."), fxRate: z.number().positive().optional().describe("Foreign-currency invoice: IDR per 1 unit on the day received. Left out: Bank Indonesia's rate of that day."), reference: z.string().max(120).optional(), notes: z.string().max(500).optional() }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const inv = await oneInvoice(e, i.invoice);
      if (inv.status !== "sent" && inv.status !== "partial") throw new BotError(inv.status === "draft" ? `${inv.number} is still a draft: post it first (post_invoice).` : inv.status === "paid" ? `${inv.number} is already paid in full.` : `${inv.number} is void.`, 409);
      const bank = await oneBank(key, e, i.bankAccount);
      const date = i.date ?? todayISO();
      const r = await recordReceipt(e.id, { invoiceId: inv.id, bankAccountId: bank.id, date, amount: i.amount ?? invoiceOutstanding(inv), fxRate: inv.currency === "IDR" ? undefined : await rateOn(inv.currency, date, i.fxRate), reference: i.reference, notes: i.notes });
      return { recorded: true, company: e.name, invoice: r.invoice.number, invoiceStatus: r.invoice.status, outstanding: invoiceOutstanding(r.invoice), receipt: r.payment.receiptNumber, payment: r.payment.id, amount: r.payment.amount, currency: r.payment.currency, bankAccount: bank.name, journalEntry: r.journal.number };
    },
  }),
  tool({
    name: "create_bill", scopes: ["admin"], write: true,
    description: "Creates a purchase bill in a company's books: a draft, or with `post` true posted at once (debit the expense or asset accounts and input PPN, credit payable and the tax withheld). The vendor is a supplier of the directory when the name or id is one; any other name is kept as given. Line amounts are before PPN, in `currency`.",
    input: z.object({
      company, vendor: z.string().min(1).max(200).describe("Name or id of a supplier in the directory, or the name to keep."), vendorNpwp: z.string().max(40).optional(), vendorInvoiceNumber: z.string().max(80).optional().describe("The number on the supplier's own invoice."),
      date: day.optional().describe("Bill date (today by default)."), dueDate: day.optional(), currency: z.string().length(3).optional().describe("IDR by default."), fxRate: z.number().positive().optional().describe("IDR per 1 unit of a foreign currency. Left out: Bank Indonesia's rate of the bill date."),
      lines: z.array(z.object({
        description: z.string().min(1).max(300), amount: z.number().min(0), account: z.string().min(1).max(120).describe("Expense or asset account: code (6-2000) or id."), taxCode: z.enum(["none", "ppn", "out_of_scope"]).optional().describe("ppn when the supplier charged PPN (none by default)."),
        withholding: z.enum(["none", "pph21", "pph23", "pph26", "pph4_2", "pph15", "pph22"]).optional().describe("Income tax the company withholds from the supplier (none by default)."), withholdingRate: z.number().min(0).max(1).optional().describe("As a fraction (0.02 for 2%). Left out: the standard rate of that tax."),
      })).min(1).max(50),
      notes: z.string().max(2000).optional(), fakturNumber: z.string().max(40).optional(), post: z.boolean().optional(),
    }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const accounts = await entityAccounts(e.id);
      const date = i.date ?? todayISO(), currency = (i.currency ?? "IDR").toUpperCase();
      const draft = await createBill(e.id, {
        vendor: await vendorOf(i.vendor, i.vendorNpwp), vendorInvoiceNumber: i.vendorInvoiceNumber, date, dueDate: i.dueDate, currency, fxRate: await rateOn(currency, date, i.fxRate),
        lines: i.lines.map((l) => ({ description: l.description, amount: l.amount, accountId: oneAccount(e, accounts, l.account).id, taxCode: l.taxCode ?? "none", withholding: l.withholding ?? "none", withholdingRate: l.withholdingRate })),
        notes: i.notes, fakturNumber: i.fakturNumber,
      });
      const bill = i.post ? await postBill(e.id, draft.id) : draft;
      return { created: true, company: e.name, bill: { id: bill.id, number: bill.number, status: bill.status, vendor: bill.vendor.name, vendorInDirectory: bill.vendor.type !== "other", date: bill.date, dueDate: bill.dueDate, currency: bill.currency, fxRate: bill.fxRate, subtotal: bill.subtotal, ppn: bill.ppnInput, withheld: bill.withholdingTotal, total: bill.total, payable: bill.amountPayable } };
    },
  }),
  tool({
    name: "post_bill", scopes: ["admin"], write: true,
    description: "Posts a draft bill: it enters the ledger and can then be paid.",
    input: z.object({ company, bill: z.string().min(1).max(100).describe("Bill number (BILL-2026-0004), id, or the supplier's invoice number.") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const bill = await postBill(e.id, (await oneBill(e, i.bill)).id);
      return { posted: true, company: e.name, bill: bill.number, status: bill.status, payable: bill.amountPayable, currency: bill.currency };
    },
  }),
  tool({
    name: "record_bill_payment", scopes: ["admin"], write: true,
    description: "Records the payment of a posted bill from a bank or cash account: the bill's balance goes down. Left out, the amount is everything still payable. This records what was paid; it moves no money. When the payment shows on an imported bank statement line, use match_bank_line instead so the line is matched too.",
    input: z.object({ company, bill: z.string().min(1).max(100), bankAccount: z.string().min(1).max(200), date: day.optional().describe("Date paid (today by default)."), amount: z.number().positive().optional().describe("In the bill's currency."), fxRate: z.number().positive().optional().describe("Foreign-currency bill: IDR per 1 unit on the day paid. Left out: Bank Indonesia's rate of that day."), reference: z.string().max(120).optional(), notes: z.string().max(500).optional() }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const bill = await oneBill(e, i.bill);
      if (bill.status !== "sent" && bill.status !== "partial") throw new BotError(bill.status === "draft" ? `${bill.number} is still a draft: post it first (post_bill).` : bill.status === "paid" ? `${bill.number} is already paid in full.` : `${bill.number} is void.`, 409);
      const bank = await oneBank(key, e, i.bankAccount);
      const date = i.date ?? todayISO();
      const r = await recordDisbursement(e.id, { billId: bill.id, bankAccountId: bank.id, date, amount: i.amount ?? billOutstanding(bill), fxRate: bill.currency === "IDR" ? undefined : await rateOn(bill.currency, date, i.fxRate), reference: i.reference, notes: i.notes });
      return { recorded: true, company: e.name, bill: r.bill.number, billStatus: r.bill.status, outstanding: billOutstanding(r.bill), payment: r.payment.id, amount: r.payment.amount, currency: r.payment.currency, bankAccount: bank.name, journalEntry: r.journal.number };
    },
  }),
  ...(["expense", "deposit"] as const).map((kind) => tool({
    name: `record_${kind}`, scopes: ["admin"], write: true,
    description: kind === "expense"
      ? "Records money paid out of a bank or cash account without a bill (bank charges, a salary, rent, a tax payment…), split over one or more accounts. Amounts are in the bank account's currency. Give `line` (the id of an unmatched statement line of that account, money out) to match it at the same time. This records what was paid; it moves no money."
      : "Records money received into a bank or cash account without an invoice (interest, a capital contribution, a loan, a refund…), split over one or more accounts. Amounts are in the bank account's currency. Give `line` (the id of an unmatched statement line of that account, money in) to match it at the same time.",
    input: z.object({
      company, bankAccount: z.string().min(1).max(200), date: day.optional().describe("Today by default; with `line`, give the line's date."), payee: z.string().max(120).optional().describe(kind === "expense" ? "Who was paid." : "Who paid."), memo: z.string().min(1).max(300).describe("What it was for."), reference: z.string().max(120).optional(),
      fxRate: z.number().positive().optional().describe("Foreign-currency bank account: IDR per 1 unit on that day. Left out: Bank Indonesia's rate."),
      lines: z.array(z.object({ account: z.string().min(1).max(120).describe("Account code or id."), description: z.string().max(200).optional(), amount: z.number().positive() })).min(1).max(30), line: z.string().max(120).optional().describe("Id of the statement line this explains."),
    }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const bank = await oneBank(key, e, i.bankAccount);
      const accounts = await entityAccounts(e.id);
      const date = i.date ?? todayISO();
      const r = await recordMoneyMove(e.id, { kind, bankAccountId: bank.id, date, payee: i.payee, memo: i.memo, reference: i.reference, fxRate: bank.currency === "IDR" ? undefined : await rateOn(bank.currency, date, i.fxRate), lines: i.lines.map((l) => ({ accountId: oneAccount(e, accounts, l.account).id, description: l.description, amount: l.amount })), bankTransactionId: i.line || undefined });
      return { recorded: true, company: e.name, kind, payment: r.payment.id, amount: r.payment.amount, currency: r.payment.currency, bankAccount: bank.name, journalEntry: r.journal.number, statementLineMatched: Boolean(r.payment.bankTransactionId), assetsRegistered: r.assets.length || undefined };
    },
  })),
  tool({
    name: "post_journal_entry", scopes: ["admin"], write: true,
    description: "Posts a manual journal entry in a company's books: at least two lines, total debits equal to total credits, amounts in IDR. For what has its own tool (an invoice, a bill, a payment, an expense, a deposit, a bank statement line), use that tool instead so the document and the bank match exist.",
    input: z.object({
      company, date: day, memo: z.string().min(1).max(300), kind: z.enum(["manual", "adjustment"]).optional().describe("adjustment for a period-end adjusting entry (manual by default)."),
      lines: z.array(z.object({ account: z.string().min(1).max(120).describe("Account code or id."), description: z.string().max(200).optional(), debit: z.number().min(0).optional(), credit: z.number().min(0).optional(), counterparty: z.string().max(120).optional(), fxAmount: z.number().positive().optional().describe("Only on a foreign-currency bank account: the amount in that currency.") })).min(2).max(100),
    }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const [accounts, banks] = await Promise.all([entityAccounts(e.id), db.list("bank_accounts", { where: { entityId: e.id } })]);
      const foreign = new Map(banks.filter((b) => b.currency !== "IDR").map((b) => [b.accountId, b.currency]));
      const lines: JournalLine[] = i.lines.map((l) => {
        const a = oneAccount(e, accounts, l.account);
        const debit = roundMoney(l.debit ?? 0), credit = roundMoney(l.credit ?? 0);
        const ccy = foreign.get(a.id), fxAmount = ccy && l.fxAmount ? roundMoney(l.fxAmount, ccy) : 0;
        return { accountId: a.id, accountCode: a.code, description: l.description || undefined, debit, credit, counterpartyName: l.counterparty || undefined, ...(ccy && fxAmount > 0 ? { currency: ccy, fxAmount, fxRate: Math.round(((debit || credit) / fxAmount) * 10000) / 10000 } : {}) };
      });
      const entry = await postJournal(e.id, { date: i.date, memo: i.memo, source: i.kind ?? "manual", lines });
      // As on the journal page: an entry that debits a fixed-asset account registers the asset for review.
      const assets = await autoRegisterAssets(e.id, entry);
      const debit = roundMoney(entry.lines.reduce((t, l) => t + l.debit, 0));
      return { posted: true, company: e.name, journalEntry: { id: entry.id, number: entry.number, date: entry.date, memo: entry.memo, debit, credit: debit, lines: entry.lines.length }, note: registerNote(assets).replace(/^[;\s]+/, "") || undefined };
    },
  }),
  tool({
    name: "void_journal_entry", scopes: ["admin"], write: true, destructive: true,
    description: "Voids a manual journal entry: it stays in the journal marked void and no longer counts in any report. An entry made by an invoice, a bill or a payment is not voided here: void that document instead (void_invoice, void_bill, reverse_payment).",
    input: z.object({ company, entry: z.string().min(1).max(100).describe("Entry number (JE-2026-0042) or id.") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const wanted = lower(i.entry);
      const found = await db.list("journal_entries", { where: (x) => x.entityId === e.id && (x.id === i.entry || lower(x.number) === wanted) });
      if (found.length !== 1) throw new BotError(`No journal entry ${i.entry} in ${e.name}.`, 404);
      if (found[0].status === "void") return { voided: true, alreadyVoid: true, company: e.name, journalEntry: found[0].number };
      if (editProblem(found[0])) throw new BotError(`${found[0].number} was made by ${found[0].source === "bank" ? "a payment, an expense, a deposit or a bank statement line" : `a document (${found[0].source})`}: void that instead (void_invoice, void_bill, reverse_payment, unmatch_bank_line).`, 409);
      const entry = await voidJournal(e.id, found[0].id);
      const assets = await afterJournalVoided(e.id, entry);
      return { voided: true, company: e.name, journalEntry: entry.number, note: registerNote(assets).replace(/^[;\s]+/, "") || undefined };
    },
  }),
  tool({
    name: "void_invoice", scopes: ["admin"], write: true, destructive: true,
    description: "Voids an invoice: it keeps its number, marked void, and leaves the ledger. An invoice with payments on it is refused: reverse the payments first (reverse_payment).",
    input: z.object({ company, invoice: z.string().min(1).max(100) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const inv = await voidInvoice(e.id, (await oneInvoice(e, i.invoice)).id);
      return { voided: true, company: e.name, invoice: inv.number, status: inv.status };
    },
  }),
  tool({
    name: "void_bill", scopes: ["admin"], write: true, destructive: true,
    description: "Voids a bill: it keeps its number, marked void, and leaves the ledger. A bill with payments on it is refused: reverse the payments first (reverse_payment).",
    input: z.object({ company, bill: z.string().min(1).max(100) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const bill = await voidBill(e.id, (await oneBill(e, i.bill)).id);
      return { voided: true, company: e.name, bill: bill.number, status: bill.status };
    },
  }),
  tool({
    name: "reverse_payment", scopes: ["admin"], write: true, destructive: true,
    description: "Reverses a recorded payment: a receipt on an invoice, a payment of a bill, an expense or a deposit. Its journal entry is voided, the invoice or bill is outstanding again, and the bank statement line it was matched to is unmatched. Payments and their ids are found with search_records (kind payments) or list_receipts.",
    input: z.object({ company, payment: z.string().min(1).max(120).describe("The payment's id, or the receipt number (RCP-2026-0003).") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const wanted = lower(i.payment);
      const found = await db.list("payments", { where: (x) => x.entityId === e.id && (x.id === i.payment || lower(x.receiptNumber) === wanted) });
      if (found.length !== 1) throw new BotError(`No payment ${i.payment} in ${e.name} (see search_records with kind payments).`, 404);
      const p = found[0];
      if (p.kind === "transfer") throw new BotError("A transfer between two bank accounts is reversed in ILA Office, under Bank.", 409);
      if (p.status === "void") return { reversed: true, alreadyReversed: true, company: e.name, payment: p.id };
      await voidPayment(e.id, p.id);
      const doc = p.invoiceId ? await db.get("invoices", p.invoiceId) : p.billId ? await db.get("bills", p.billId) : null;
      return { reversed: true, company: e.name, payment: p.id, receipt: p.receiptNumber, was: isMoneyMove(p) ? (p.kind === "receipt" ? "deposit" : "expense") : p.invoiceId ? "receipt on an invoice" : "payment of a bill", amount: p.amount, currency: p.currency, document: doc?.number, documentStatus: doc?.status };
    },
  }),
  tool({
    name: "unmatch_bank_line", scopes: ["admin"], write: true, destructive: true,
    description: "Undoes the match of a bank statement line: the receipt, the bill payment or the entry that was recorded from the line is reversed, and the line is unmatched again, ready to be booked differently.",
    input: z.object({ company, line: z.string().min(1).max(120).describe("Id of the statement line.") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      await unmatchBankTransaction(e.id, i.line);
      const tx = await db.get("bank_transactions", i.line);
      return { company: e.name, line: i.line, status: tx?.status };
    },
  }),
  tool({
    name: "sign_off_reconciliation", scopes: ["admin"], write: true,
    description: "Signs a month's bank reconciliation off for one bank account. Refused unless the statement balance agrees with the books once the outstanding items are listed (see bank_reconciliation: `reconciled` must be true). `statementBalance` is the closing balance printed on the bank statement, needed when the imported lines carry no running balance.",
    input: z.object({ company, bankAccount: z.string().min(1).max(200), month: z.string().regex(/^\d{4}-\d{2}$/).describe("YYYY-MM."), statementBalance: z.number().optional(), note: z.string().max(500).optional() }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const bank = await oneBank(key, e, i.bankAccount);
      const r = await signOffReconciliation(e.id, bank.id, { period: i.month, statementBalance: i.statementBalance, note: i.note }, { name: `${key.label} (API key)` });
      return { signedOff: true, company: e.name, bankAccount: bank.name, month: r.reconciliation.period, statementBalance: r.reconciliation.statementBalance, booksBalance: r.reconciliation.ledgerBalance, notInBooks: r.reconciliation.unbookedCount, notOnStatement: r.reconciliation.unpresentedCount, signedOffThrough: r.bank.reconciledThrough };
    },
  }),
] as unknown as BotTool<never>[];

// ---------- Serving them ----------

export function toolsFor(key: Pick<ApiKey, "scopes">): BotTool<never>[] {
  const mine = scopesOf(key);
  return BOT_TOOLS.filter((t) => t.scopes.some((s) => mine.includes(s)));
}

/** JSON Schema of a tool's arguments, as function calling and MCP expect it. */
export function parametersOf(t: BotTool<never>): Record<string, unknown> {
  const { $schema: _schema, ...schema } = z.toJSONSchema(t.input) as Record<string, unknown>;
  return schema;
}

/** Runs one tool for a key: permission, arguments, hourly limit for changes, then the tool. */
export async function callTool(key: Key, name: string, args: unknown): Promise<unknown> {
  const t = BOT_TOOLS.find((x) => x.name === name);
  if (!t) throw new BotError(`Unknown tool "${String(name).slice(0, 60)}".`, 404);
  const mine = scopesOf(key);
  if (!t.scopes.some((s) => mine.includes(s))) throw new BotError(`This key may not use ${t.name}. It was created to: ${mine.map((s) => BOT_SCOPE_LABELS[s].toLowerCase()).join("; ")}. An administrator can create a key with more under Settings, API access.`, 403);
  const input = t.input.parse(args ?? {});
  if (t.write) { try { await countWrite(key.id); } catch (e) { if (e instanceof ApiLimitError) throw new BotError(e.message, 429); throw e; } }
  try {
    return await t.run(key, input);
  } catch (e) {
    if (e instanceof ClientError) throw new BotError(`${e.message}${e.existingId ? ` Its id is ${e.existingId}.` : ""}`, e.existingId ? 409 : 400);
    if (e instanceof BooksError || e instanceof PostingError) throw new BotError(e.message, 409);
    throw e;
  }
}
