/**
 * What the bot's tools share (lib/bot-tools.ts, lib/bot-tools-office.ts): the shape of a tool, the argument types
 * every tool describes the same way, and finding the records a model names (a company, a bank account, an account
 * of the chart, an invoice, a bill) with a refusal the model can read when it names none or several.
 */
import { z } from "zod";
import { db } from "./db";
import { hasScope, type ApiKey, type BotScope } from "./api-keys";
import { linkChartBanks } from "./bank-accounts";
import { BotError } from "./bot-api";
import { getFxRate } from "./fx";
import type { Account, BankAccount, Bill, Entity, Invoice } from "./types";

export type Key = Pick<ApiKey, "id" | "label" | "anyRecipient" | "scopes">;

export interface BotTool<I = unknown> {
  name: string; description: string;
  /** The key needs one of these permissions. */ scopes: BotScope[];
  /** Changes something: counted against the key's hourly limit. */ write?: boolean;
  /** Undoes or cancels something already in the books. */ destructive?: boolean;
  /** How many changes one call counts for against the hourly limit (1 when absent): a bulk tool weighs its batch. */ weight?: (input: I) => number;
  input: z.ZodType<I>;
  run: (key: Key, input: I) => Promise<unknown>;
}
export const tool = <I>(t: BotTool<I>): BotTool<I> => t;

// ---------- Finding what the model names ----------

export const lower = (s: string | undefined) => (s ?? "").trim().toLowerCase();

/** The one company (set of books) a name or id points at. */
export async function oneEntity(ref: string): Promise<Entity> {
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
export async function linkBanks(key: Key, entity: Entity): Promise<void> {
  if (hasScope(key, "reconcile")) await linkChartBanks(entity.id, { baseCurrency: entity.baseCurrency });
}

export async function oneBank(key: Key, entity: Entity, ref: string): Promise<BankAccount> {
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
export function oneAccount(entity: Entity, accounts: Account[], ref: string): Account {
  const wanted = lower(ref);
  const exact = accounts.filter((a) => a.id === ref || lower(a.code) === wanted);
  const found = exact.length ? exact : accounts.filter((a) => lower(a.name) === wanted);
  if (found.length === 0) throw new BotError(`No account "${ref}" in the chart of ${entity.name}. Give its code (see search_records with kind accounts).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several accounts: ${found.map((a) => `${a.code} ${a.name}`).join(", ")}. Give the code.`, 409);
  if (!found[0].active) throw new BotError(`Account ${found[0].code} ${found[0].name} is inactive.`, 409);
  return found[0];
}

export async function oneInvoice(entity: Entity, ref: string): Promise<Invoice> {
  const wanted = lower(ref);
  const found = await db.list("invoices", { where: (x) => x.entityId === entity.id && (x.id === ref || lower(x.number) === wanted) });
  if (found.length !== 1) throw new BotError(`No invoice ${ref} in ${entity.name} (see list_invoices).`, 404);
  return found[0];
}

export async function oneBill(entity: Entity, ref: string): Promise<Bill> {
  const wanted = lower(ref);
  const mine = await db.list("bills", { where: { entityId: entity.id } });
  const exact = mine.filter((x) => x.id === ref || lower(x.number) === wanted);
  const found = exact.length ? exact : mine.filter((x) => x.status !== "void" && lower(x.vendorInvoiceNumber) === wanted);
  if (found.length === 0) throw new BotError(`No bill ${ref} in ${entity.name} (see search_records with kind bills).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several bills: ${found.map((x) => x.number).join(", ")}. Give the bill number.`, 409);
  return found[0];
}

/** IDR per 1 unit of a currency on a date: as given, else Bank Indonesia's rate. */
export async function rateOn(currency: string, date: string, given?: number): Promise<number> {
  if (currency === "IDR") return 1;
  if (given && given > 0) return given;
  const rate = (await getFxRate(currency, date).catch(() => null))?.rate.mid;
  if (!rate) throw new BotError(`No Bank Indonesia rate could be read for ${currency} on ${date}: give \`fxRate\` (IDR per 1 ${currency}).`, 422);
  return rate;
}

// ---------- Arguments every tool describes the same way ----------

export const company = z.string().min(1).max(200).describe("Company name or id, as given by list_companies.");
export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date, YYYY-MM-DD.");
export const month = z.string().regex(/^\d{4}-\d{2}$/).describe("Month, YYYY-MM.");
export const limit = z.number().int().min(1).max(200).optional().describe("How many to return (25 by default, 200 at most).");
