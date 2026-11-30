/**
 * Bank accounts that already exist in the chart of accounts (accounting team: "why do we need to create new bank
 * accounts if they have already been imported from QuickBooks?").
 *
 * The Bank and Reconciliation menus work on bank account records (lib/types.ts `BankAccount`: currency, statement
 * lines, reconciliations), each tied to one GL account. A chart migrated from QuickBooks brings the GL accounts
 * only, so its banks did not show there until someone created a record for each by hand. These rules say which GL
 * accounts are bank or cash accounts in use, so the record is made for them automatically
 * (lib/bank-accounts.ts `linkChartBanks`). Pure: no database.
 *
 * A GL account gets its bank account record when it is active, is a bank or cash account, has none yet, and:
 * - bank: always, except the two placeholders of the standard chart ("Bank IDR", "Bank USD") while nothing was
 *   ever posted on them;
 * - cash: once something was posted on it (the standard "Cash on hand" and QuickBooks' "Cash and cash equivalents"
 *   heading stay out while they are empty).
 * An account whose name says it is not money (a receivable or a loan typed as "Bank" in QuickBooks) is left out;
 * it can still be added by hand. An account that was linked once and then deactivated is never linked again.
 */
import { buildAccounts } from "./coa";
import { currenciesInName } from "./bank-sections";
import type { Account, BankAccount, JournalEntry } from "./types";

export interface ChartBank { accountId: string; name: string; currency: string; bankName?: string; accountNumber?: string }

/** Names of the bank and cash accounts of the standard chart, by code. */
const STANDARD = new Map(buildAccounts("", () => "").filter((a) => a.subtype === "bank" || a.subtype === "cash").map((a) => [a.code, a.name]));
const NOT_MONEY = /receivable|payable|piutang|hutang|utang|loan|pinjaman/i;
/** Banks recognised in an account name, with the name they are printed under. */
const BANKS: Array<[RegExp, string]> = [
  [/\bOCBC\b/i, "OCBC"], [/\bMANDIRI\b/i, "Mandiri"], [/\bBCA\b/i, "BCA"], [/\bBNI\b/i, "BNI"], [/\bBRI\b/i, "BRI"], [/\bBTN\b/i, "BTN"], [/\bBSI\b/i, "BSI"],
  [/\bDANAMON\b/i, "Danamon"], [/\bCIMB\b/i, "CIMB Niaga"], [/\bPERMATA\b/i, "Permata"], [/\bMAYBANK\b/i, "Maybank"], [/\bPANIN\b/i, "Panin"], [/\bUOB\b/i, "UOB"],
  [/\bHSBC\b/i, "HSBC"], [/\bDBS\b/i, "DBS"], [/\bJAGO\b/i, "Bank Jago"], [/\bASPIRE\b/i, "Aspire"], [/\bWISE\b/i, "Wise"], [/\bAIRWALLEX\b/i, "Airwallex"],
];
/** Share of an account's lines a foreign currency must carry for the account to be taken as kept in it. */
const DOMINANT = 0.6;

/** The bank and the account number an account name carries: "Mandiri 1450016808475" → Mandiri, 1450016808475. */
export function bankDetailsFromName(name: string): { bankName?: string; accountNumber?: string } {
  return { bankName: BANKS.find(([re]) => re.test(name))?.[1], accountNumber: /(?<!\d)\d{8,20}(?!\d)/.exec(name)?.[0] };
}

/** The GL accounts that should have a bank account record and have none, with the details the record starts with. */
export function chartBanksToLink(input: { accounts: Account[]; banks: ReadonlyArray<Pick<BankAccount, "accountId">>; entries: JournalEntry[]; baseCurrency?: string }): ChartBank[] {
  const linked = new Set(input.banks.map((b) => b.accountId));
  const open = input.accounts.filter((a) => a.active && (a.subtype === "bank" || a.subtype === "cash") && !linked.has(a.id) && !NOT_MONEY.test(a.name));
  if (open.length === 0) return [];
  const wanted = new Set(open.map((a) => a.id));
  const use = new Map<string, { lines: number; currencies: Map<string, number> }>();
  for (const e of input.entries) {
    if (e.status !== "posted") continue;
    for (const l of e.lines) {
      if (!wanted.has(l.accountId)) continue;
      const u = use.get(l.accountId) ?? { lines: 0, currencies: new Map<string, number>() };
      u.lines++;
      if (l.currency && l.currency !== "IDR") u.currencies.set(l.currency, (u.currencies.get(l.currency) ?? 0) + 1);
      use.set(l.accountId, u);
    }
  }
  const base = (input.baseCurrency ?? "IDR").toUpperCase();
  return open
    .filter((a) => {
      const lines = use.get(a.id)?.lines ?? 0;
      if (a.subtype === "cash") return lines > 0;
      const placeholder = !a.qboName && STANDARD.get(a.code) === a.name;
      return !(placeholder && lines === 0);
    })
    .sort((x, y) => x.code.localeCompare(y.code))
    .map((a): ChartBank => {
      // The currency: the code in the name ("OCBC - USD"), else the currency most of its lines were posted in, else the entity's.
      const named = currenciesInName(a.name);
      const u = use.get(a.id);
      const posted = u ? [...u.currencies].sort((x, y) => y[1] - x[1])[0] : undefined;
      const currency = named.length === 1 ? named[0] : posted && posted[1] / u!.lines >= DOMINANT ? posted[0] : base;
      return { accountId: a.id, name: a.name, currency, ...bankDetailsFromName(a.name) };
    });
}
