/**
 * Recurring invoices for a key that works as an administrator: the renewals a firm bills every month, quarter or
 * year (lib/recurring.ts for the dates, lib/recurring-services.ts for the templates and the daily run). Built for
 * moving them over from another system: one at a time or a hundred in one call.
 *
 * Two things a program gets wrong, refused here:
 * - a first date in the past. The daily run creates every occurrence that is due, so a template started last year
 *   would bill a year of invoices tomorrow morning;
 * - the same recurring invoice twice (a retry, a second pass over the same list), which would bill the client double
 *   from then on. The same customer, frequency, currency, amount and first line is the same recurring invoice.
 */
import { z } from "zod";
import { db } from "./db";
import { findByTag } from "./balances";
import { company, day, lower, oneAccount, oneEntity, tool, type BotTool, type Key } from "./bot-kit";
import { BotError } from "./bot-api";
import { BooksError, entityAccounts } from "./books";
import { todayISO } from "./dates";
import { getFxRate } from "./fx";
import { normName } from "./importers";
import { roundMoney } from "./money";
import { RECURRING_FREQUENCIES, dayOfMonthOf, payloadOf, templateSummary, type InvoicePayload } from "./recurring";
import { createTemplate, deleteTemplate, setStatus, updateInvoiceTemplatePayload, updateTemplate } from "./recurring-services";
import { fullName } from "./util";
import type { Account, Company, Contact, Entity, Invoice, RecurringTemplate } from "./types";

const FREQUENCY = z.enum(RECURRING_FREQUENCIES as [string, ...string[]]).describe("weekly, monthly, quarterly (every 3 months), semiannual (every 6 months) or annual.");
const FREQUENCY_HELP = "Other intervals (every 2 months, every 2 years) do not exist here: say so instead of choosing the nearest.";

const lineShape = z.object({
  description: z.string().min(1).max(300), qty: z.number().positive().optional().describe("1 by default."), unitPrice: z.number().min(0),
  account: z.string().max(120).optional().describe("Revenue account: code (4-1000) or id. Left out: the company's default revenue account."),
  taxCode: z.enum(["none", "ppn", "out_of_scope"]).optional().describe("Left out: ppn for a VAT-registered company, none otherwise."),
});

const itemShape = {
  customer: z.string().min(1).max(200).describe("Name or id of a client or contact in the directory, or the name to print."),
  customerQuickBooksId: z.string().max(60).optional().describe("The customer's id in QuickBooks: finds the client that was imported with it, whatever its name."),
  customerNpwp: z.string().max(40).optional(), customerAddress: z.string().max(400).optional(),
  customerEmail: z.string().max(254).optional().describe("Only for a key that may choose recipients; otherwise the address comes from the directory."),
  name: z.string().max(160).optional().describe("How it is listed (\"Invoice · <customer>\" by default)."),
  frequency: FREQUENCY, firstDate: day.describe("Date of the next invoice to create, YYYY-MM-DD. Not in the past."),
  dayOfMonth: z.number().int().min(1).max(31).optional().describe("Day the later invoices are dated (the day of `firstDate` by default; 31 means the month's last day)."),
  endDate: day.optional().describe("No invoice is created after this date."), dueDays: z.number().int().min(0).max(365).optional().describe("Days after the invoice date it is due (the company's payment term by default)."),
  autoPost: z.boolean().optional().describe("true (default): each invoice is posted when created. false: created as a draft for a person to check."),
  currency: z.string().length(3).optional().describe("IDR by default."), fxRate: z.number().positive().optional().describe("Foreign currency: IDR per 1 unit, used only on a day Bank Indonesia's rate cannot be read."),
  lines: z.array(lineShape).min(1).max(50), discount: z.number().min(0).optional(), pricesIncludeTax: z.boolean().optional(), notes: z.string().max(2000).optional(),
};
const item = z.object(itemShape);
type Item = z.infer<typeof item>;

/** The clients and contacts of the directory, read once for a whole batch. */
interface Directory { companies: Company[]; contacts: Contact[] }
const directory = async (): Promise<Directory> => { const [companies, contacts] = await Promise.all([db.list("companies"), db.list("contacts")]); return { companies, contacts }; };

function customerIn(dir: Directory, i: Pick<Item, "customer" | "customerQuickBooksId" | "customerNpwp" | "customerAddress" | "customerEmail">): Invoice["customer"] {
  const wanted = lower(i.customer), qbo = i.customerQuickBooksId?.trim();
  const extra = { email: i.customerEmail?.trim() || undefined, npwp: i.customerNpwp?.trim() || undefined, address: i.customerAddress?.trim() || undefined };
  const byQbo = qbo ? dir.companies.filter((c) => c.qboCustomerId === qbo) : [];
  const companies = byQbo.length ? byQbo : dir.companies.filter((c) => c.id === i.customer || lower(c.name) === wanted);
  const loose = companies.length ? companies : dir.companies.filter((c) => normName(c.name) === normName(i.customer));
  if (loose.length > 1) throw new BotError(`"${i.customer}" fits several clients (${loose.slice(0, 5).map((c) => c.name).join(", ")}): give the client's id.`, 409);
  if (loose.length === 1) return { type: "company", id: loose[0].id, name: loose[0].name, email: extra.email, npwp: extra.npwp ?? loose[0].npwp, address: extra.address ?? loose[0].address };
  const contacts = qbo ? dir.contacts.filter((c) => c.qboCustomerId === qbo) : [];
  const people = contacts.length ? contacts : dir.contacts.filter((c) => c.id === i.customer || lower(fullName(c)) === wanted);
  if (people.length === 1) return { type: "contact", id: people[0].id, name: fullName(people[0]), ...extra };
  return { type: "other", name: i.customer.replace(/\s+/g, " ").trim(), ...extra };
}

const totalOf = (p: Pick<InvoicePayload, "lines" | "discount" | "currency">) => roundMoney(p.lines.reduce((t, l) => t + l.qty * l.unitPrice, 0) - (p.discount ?? 0), p.currency);
const partyKey = (c: Invoice["customer"]) => (c.id ? `id:${c.id}` : `name:${normName(c.name)}`);
/** What makes two recurring invoices the same one. */
const twinKey = (frequency: string, p: InvoicePayload) => [partyKey(p.customer), frequency, p.currency, totalOf(p), normName(p.lines[0]?.description)].join("|");

function linesOf(e: Entity, accounts: Account[], lines: Item["lines"]): InvoicePayload["lines"] {
  const fallback = findByTag(accounts, "sales_default");
  return lines.map((l) => {
    const account = l.account ? oneAccount(e, accounts, l.account) : fallback;
    if (!account) throw new BotError(`${e.name} has no default revenue account: give \`account\` on each line.`, 409);
    return { description: l.description.trim(), qty: l.qty ?? 1, unitPrice: l.unitPrice, accountId: account.id, taxCode: l.taxCode ?? (e.tax?.pkp ? "ppn" : "none") };
  });
}

function viewOf(t: RecurringTemplate, banks: Map<string, string> = new Map()) {
  const s = templateSummary(t, t.kind === "expense" || t.kind === "deposit" ? banks.get((t.payload as { bankAccountId?: string })?.bankAccountId ?? "") : undefined);
  const last = t.runs[t.runs.length - 1];
  const failed = t.runs.filter((r) => r.error).length;
  return {
    id: t.id, name: t.name, kind: t.kind, party: s.party, frequency: t.frequency, dayOfMonth: t.dayOfMonth, nextDate: t.status === "ended" ? undefined : t.nextDate, endDate: t.endDate, status: t.status,
    createdAs: t.kind === "invoice" || t.kind === "bill" ? (t.autoPost ? "posted" : "draft") : undefined, dueDays: t.dueDays, currency: s.currency, amountBeforeTax: roundMoney(s.amount, s.currency),
    lines: s.lines.map((l) => ({ description: l.label, detail: l.sub, amount: l.amount })), created: t.runs.length - failed, failed: failed || undefined,
    lastRun: last ? { date: last.date, document: last.number, error: last.error } : undefined,
  };
}

async function oneTemplate(e: Entity, ref: string): Promise<RecurringTemplate> {
  const all = await db.list("recurring_templates", { where: { entityId: e.id } });
  const wanted = lower(ref);
  const exact = all.filter((t) => t.id === ref || lower(t.name) === wanted);
  const found = exact.length ? exact : all.filter((t) => lower(t.name).includes(wanted));
  if (found.length === 0) throw new BotError(`No recurring document "${ref}" in ${e.name} (see recurring_documents).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several recurring documents: ${found.slice(0, 6).map((t) => t.name).join(", ")}. Give the id.`, 409);
  return found[0];
}

interface Outcome { created: ReturnType<typeof viewOf>[]; skipped: Array<{ index: number; customer: string; reason: string; existingId: string }>; failed: Array<{ index: number; customer: string; message: string; status: BotError["status"] }> }

/** Creates the recurring invoices of one company; each item stands alone, so one that is refused does not stop the others. */
async function makeRecurringInvoices(key: Key, e: Entity, items: Item[]): Promise<Outcome> {
  const [accounts, dir, existing] = await Promise.all([entityAccounts(e.id), directory(), db.list("recurring_templates", { where: { entityId: e.id } })]);
  const taken = new Map(existing.filter((t) => t.kind === "invoice" && t.status !== "ended").map((t) => [twinKey(t.frequency, payloadOf({ kind: "invoice", payload: t.payload })), t.id]));
  const today = todayISO();
  const rates = new Map<string, number>();
  const out: Outcome = { created: [], skipped: [], failed: [] };
  for (const [index, i] of items.entries()) {
    try {
      if (i.customerEmail && !key.anyRecipient) throw new BotError("This key sends to the address on record only, so it cannot put an email address on an invoice. Leave `customerEmail` out.", 403);
      if (i.firstDate < today) throw new BotError(`The first date (${i.firstDate}) is in the past: every invoice missed since then would be created at the next daily run. Give the date of the next invoice to create.`);
      if (i.endDate && i.endDate < i.firstDate) throw new BotError("The end date is before the first date.");
      const currency = (i.currency ?? "IDR").toUpperCase();
      let fxRate = 1;
      if (currency !== "IDR") {
        fxRate = i.fxRate ?? rates.get(currency) ?? (await getFxRate(currency, today).catch(() => null))?.rate.mid ?? 0;
        if (!(fxRate > 0)) throw new BotError(`No Bank Indonesia rate could be read for ${currency}: give \`fxRate\` (IDR per 1 ${currency}) to fall back on.`, 422);
        rates.set(currency, fxRate);
      }
      const payload: InvoicePayload = { customer: customerIn(dir, i), currency, fxRate, lines: linesOf(e, accounts, i.lines), discount: i.discount || undefined, notes: i.notes?.trim() || undefined, pricesIncludeTax: i.pricesIncludeTax || undefined };
      if (!(totalOf(payload) > 0)) throw new BotError("The invoice would be for nothing: check the quantities, the prices and the discount.");
      const twin = taken.get(twinKey(i.frequency, payload));
      if (twin) { out.skipped.push({ index, customer: payload.customer.name, reason: "The same recurring invoice already exists (same customer, frequency, amount and first line).", existingId: twin }); continue; }
      const t = await createTemplate(e.id, {
        kind: "invoice", name: (i.name?.trim() || `Invoice · ${payload.customer.name}`).slice(0, 160), frequency: i.frequency as RecurringTemplate["frequency"], dayOfMonth: i.dayOfMonth ?? dayOfMonthOf(i.firstDate),
        startDate: i.firstDate, nextDate: i.firstDate, endDate: i.endDate, status: "active", autoPost: i.autoPost ?? true, dueDays: i.dueDays, payload,
      });
      taken.set(twinKey(i.frequency, payload), t.id);
      out.created.push({ ...viewOf(t), ...(payload.customer.type === "other" ? { note: "The customer is not in the directory: no email address is on record for it." } : {}) });
    } catch (err) {
      if (!(err instanceof BotError) && !(err instanceof BooksError)) throw err;
      out.failed.push({ index, customer: i.customer, message: (err as Error).message, status: err instanceof BotError ? err.status : 409 });
    }
  }
  return out;
}

export const RECURRING_TOOLS = [
  tool({
    name: "recurring_documents", scopes: ["read"],
    description: "The recurring documents of a company: invoices, bills, expenses, deposits and journal entries the application creates by itself on a schedule. Each with its customer or supplier, frequency, next date, status (active, paused, ended), amount before tax, how many documents it has created, and the error of its last run when it failed.",
    input: z.object({ company, kind: z.enum(["invoice", "bill", "expense", "deposit", "journal"]).optional(), status: z.enum(["active", "paused", "ended"]).optional(), search: z.string().max(120).optional().describe("Part of the name or of the customer's name."), dueBy: day.optional().describe("Only those whose next date is on or before this date."), limit: z.number().int().min(1).max(500).optional().describe("100 by default.") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const [all, banks] = await Promise.all([db.list("recurring_templates", { where: { entityId: e.id } }), db.list("bank_accounts", { where: { entityId: e.id } })]);
      const currencies = new Map(banks.map((b) => [b.id, b.currency]));
      const needle = lower(i.search);
      const rows = all.map((t) => viewOf(t, currencies)).filter((t) => (!i.kind || t.kind === i.kind) && (!i.status || t.status === i.status) && (!needle || lower(t.name).includes(needle) || lower(t.party).includes(needle)) && (!i.dueBy || (t.nextDate !== undefined && t.nextDate <= i.dueBy)))
        .sort((a, b) => (a.nextDate ?? "9999").localeCompare(b.nextDate ?? "9999") || a.name.localeCompare(b.name));
      const page = rows.slice(0, i.limit ?? 100);
      return { company: e.name, total: rows.length, returned: page.length, active: rows.filter((t) => t.status === "active").length, withFailedRuns: rows.filter((t) => t.failed).length, recurring: page };
    },
  }),
  tool({
    name: "create_recurring_invoice", scopes: ["admin"], write: true,
    description: `Sets up an invoice the application creates by itself on a schedule (a monthly retainer, a yearly renewal). From \`firstDate\` on, the daily run creates each invoice on its date, posted unless \`autoPost\` is false. It creates invoices; it does not email them. ${FREQUENCY_HELP} Refused when the same recurring invoice already exists, and when \`firstDate\` is in the past.`,
    input: z.object({ company, ...itemShape }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const r = await makeRecurringInvoices(key, e, [i]);
      if (r.failed.length) throw new BotError(r.failed[0].message, r.failed[0].status);
      if (r.skipped.length) throw new BotError(`${r.skipped[0].reason} Its id is ${r.skipped[0].existingId}.`, 409);
      return { created: true, company: e.name, recurring: r.created[0] };
    },
  }),
  tool({
    name: "create_recurring_invoices", scopes: ["admin"], write: true, weight: (i: { invoices: unknown[] }) => i.invoices.length / 10,
    description: `Sets up many recurring invoices of one company in a single call, up to 100: for moving renewals over from another system. Each one is checked on its own: those that already exist are reported under \`skipped\` with the id of the existing one, those that cannot be created under \`failed\` with the reason, and the rest are created. Safe to send again: nothing is created twice. ${FREQUENCY_HELP}`,
    input: z.object({ company, invoices: z.array(item).min(1).max(100) }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const r = await makeRecurringInvoices(key, e, i.invoices);
      return { company: e.name, sent: i.invoices.length, created: r.created.length, skipped: r.skipped.length, failed: r.failed.length, notInDirectory: r.created.filter((c) => "note" in c).length || undefined, recurring: r.created.map((c) => ({ id: c.id, name: c.name, party: c.party, frequency: c.frequency, nextDate: c.nextDate, amountBeforeTax: c.amountBeforeTax, currency: c.currency, note: (c as { note?: string }).note })), skippedList: r.skipped, failedList: r.failed.map(({ index, customer, message }) => ({ index, customer, message })) };
    },
  }),
  tool({
    name: "update_recurring", scopes: ["admin"], write: true,
    description: `Changes a recurring document: its name, frequency, next date, end date, whether its documents are posted or left as drafts, or pauses and resumes it (\`status\`). For a recurring invoice also what it bills: \`lines\` replaces all its lines, for a new price at renewal. Documents already created are untouched. ${FREQUENCY_HELP}`,
    input: z.object({
      company, recurring: z.string().min(1).max(160).describe("Its id or name, from recurring_documents."), name: z.string().min(1).max(160).optional(), frequency: FREQUENCY.optional(), dayOfMonth: z.number().int().min(1).max(31).optional(),
      nextDate: day.optional().describe("Date of the next document to create. Not in the past."), endDate: day.nullable().optional().describe("null clears it."), autoPost: z.boolean().optional(), dueDays: z.number().int().min(0).max(365).optional(),
      status: z.enum(["active", "paused"]).optional().describe("paused stops the daily run for it; active resumes it."), lines: z.array(lineShape).min(1).max(50).optional(), discount: z.number().min(0).optional(), notes: z.string().max(2000).optional(), pricesIncludeTax: z.boolean().optional(),
    }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      let t = await oneTemplate(e, i.recurring);
      const today = todayISO();
      if (i.nextDate && i.nextDate < today) throw new BotError(`The next date (${i.nextDate}) is in the past: every document missed since then would be created at the next daily run.`);
      // Resuming one whose date has passed would create everything it skipped while paused: the date is moved first.
      if (i.status === "active" && t.status === "paused" && (i.nextDate ?? t.nextDate) < today) throw new BotError(`Its next date (${t.nextDate}) has passed while it was paused. Give \`nextDate\` with the resume, so the invoices skipped meanwhile are not all created at once.`, 409);
      const content = i.lines !== undefined || i.discount !== undefined || i.notes !== undefined || i.pricesIncludeTax !== undefined;
      const schedule = Object.fromEntries(Object.entries({ name: i.name, frequency: i.frequency, dayOfMonth: i.dayOfMonth, nextDate: i.nextDate, autoPost: i.autoPost, dueDays: i.dueDays }).filter(([, v]) => v !== undefined));
      if (i.endDate !== undefined) Object.assign(schedule, { endDate: i.endDate ?? undefined });
      if (!content && Object.keys(schedule).length === 0 && !i.status) throw new BotError("Say what to change.");
      if (content) {
        if (t.kind !== "invoice") throw new BotError(`${t.name} is a recurring ${t.kind}: only a recurring invoice has its lines changed here.`, 409);
        const p = payloadOf({ kind: "invoice", payload: t.payload });
        const next: InvoicePayload = { ...p, lines: i.lines ? linesOf(e, await entityAccounts(e.id), i.lines) : p.lines, discount: i.discount !== undefined ? i.discount || undefined : p.discount, notes: i.notes !== undefined ? i.notes.trim() || undefined : p.notes, pricesIncludeTax: i.pricesIncludeTax !== undefined ? i.pricesIncludeTax || undefined : p.pricesIncludeTax };
        if (!(totalOf(next) > 0)) throw new BotError("The invoice would be for nothing: check the quantities, the prices and the discount.");
        t = await updateInvoiceTemplatePayload(e.id, t.id, next);
      }
      if (Object.keys(schedule).length) t = await updateTemplate(e.id, t.id, schedule as Parameters<typeof updateTemplate>[2]);
      if (i.status && i.status !== t.status) t = await setStatus(e.id, t.id, i.status);
      return { updated: true, company: e.name, changed: [...Object.keys(schedule), ...(content ? ["content"] : []), ...(i.status ? ["status"] : [])], recurring: viewOf(t) };
    },
  }),
  tool({
    name: "delete_recurring", scopes: ["admin"], write: true, destructive: true,
    description: "Deletes a recurring document: nothing more is created from it. The invoices and other documents it already created stay as they are. To stop it for a while, pause it with update_recurring instead.",
    input: z.object({ company, recurring: z.string().min(1).max(160) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const t = await oneTemplate(e, i.recurring);
      await deleteTemplate(e.id, t.id);
      return { deleted: true, company: e.name, recurring: t.name, documentsItCreated: t.runs.filter((r) => !r.error).length };
    },
  }),
] as unknown as BotTool<never>[];
