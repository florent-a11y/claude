/**
 * A statement that lists several currencies (one OCBC PDF carries the IDR, USD and EUR accounts) is imported in one
 * go: each currency section goes to the bank account kept in that currency, and a currency the entity has no bank
 * account for yet gets one created on the spot. Pure rules, shared by the import screen, its API and the tests.
 */

export interface SectionBank { id: string; name: string; currency: string; active?: boolean; /** Statement lines stored on the account (0 lets its currency be corrected). */ lines?: number }
export interface GlOption { id: string; code: string; name: string }

/** Destination values of a section besides a bank account id. */
export const NEW_BANK = "__new__";
export const SKIP_SECTION = "__skip__";
/** Prefix of a destination that is an account to switch to the section's currency first (see `convertible`). */
export const SWITCH_PREFIX = "switch:";
/** GL choice of a new bank account: create a GL account for it. */
export const NEW_GL = "__new__";

export interface SectionPlan {
  currency: string;
  lines: number;
  /** Active bank accounts of the entity kept in that currency. */
  candidates: SectionBank[];
  /**
   * Accounts that look like this currency's account but are set to another one: the name carries the currency code
   * ("OCBC USD" saved with currency IDR, the form's default) and no statement line was stored on them yet. Choosing
   * one switches it to the section's currency, then imports into it.
   */
  convertible: SectionBank[];
  /**
   * Default destination: a bank account id; SWITCH_PREFIX + id for the one convertible account when the entity has no
   * account in that currency; NEW_BANK when it has neither; "" when several fit and the user must choose.
   */
  target: string;
}

const ccy = (s: string) => s.trim().toUpperCase();

/** Currencies a bank account may be named for; the same codes the statement reader recognises (lib/bank-pdf.ts). */
export const BANK_NAME_CURRENCIES = ["IDR", "USD", "EUR", "SGD", "AUD", "GBP", "JPY", "HKD", "CNY", "CNH", "CHF", "MYR", "THB", "NZD", "CAD", "AED", "SAR", "KRW", "INR", "PHP", "VND", "TWD"] as const;

/** The currency codes a bank account's name carries as words of their own: "OCBC - USD" → ["USD"], "USD to IDR sweep" → ["USD", "IDR"]. */
export function currenciesInName(name: string): string[] {
  const words = new Set(name.toUpperCase().split(/[^A-Z]+/));
  return BANK_NAME_CURRENCIES.filter((c) => words.has(c));
}

/**
 * The currency an account is named for when that is not the one it is kept in: "OCBC - USD" saved with currency IDR
 * (the form's default) gives "USD". Undefined when the name carries no code, its own code, or several codes.
 */
export function misnamedCurrency(bank: Pick<SectionBank, "name" | "currency">): string | undefined {
  const named = currenciesInName(bank.name);
  return named.length === 1 && named[0] !== ccy(bank.currency) ? named[0] : undefined;
}

/**
 * Where each currency section goes by default. The account the import was opened from takes its own currency; any
 * other currency goes to the only active account kept in it, to a new account when there is none, and is left for
 * the user to choose when there are several. Sections come back with the opened account's currency first, then by
 * number of lines.
 *
 * The opened account may itself be the one saved in the wrong currency: "OCBC - USD" kept in IDR, no line stored yet,
 * and the statement has a USD section. It is then the USD account: that section goes to it (switched to USD first),
 * and the section in the currency it was wrongly saved in goes to the entity's other account in that currency, never
 * to it.
 */
export function planSections(currencies: Record<string, number>, banks: SectionBank[], opened: SectionBank): SectionPlan[] {
  const found = new Set(Object.entries(currencies).filter(([, lines]) => lines > 0).map(([code]) => ccy(code)));
  const wrong = misnamedCurrency(opened);
  // The currency the opened account really stands for in this import.
  const openedAs = wrong && found.has(wrong) && canChangeBankCurrency(opened.lines) ? wrong : undefined;
  const own = openedAs ?? ccy(opened.currency);
  const others = banks.filter((b) => b.active !== false && b.id !== opened.id);
  return [...found]
    .map((currency): SectionPlan => {
      const lines = currencies[Object.keys(currencies).find((k) => ccy(k) === currency)!];
      const candidates = others.filter((b) => ccy(b.currency) === currency);
      if (currency === own) {
        // The opened account takes it: as it is, or once switched to the currency it is named for.
        return openedAs
          ? { currency, lines, candidates, convertible: [opened], target: `${SWITCH_PREFIX}${opened.id}` }
          : { currency, lines, candidates: [opened, ...candidates], convertible: [], target: opened.id };
      }
      const convertible = others.filter((b) => ccy(b.currency) !== currency && canChangeBankCurrency(b.lines) && currenciesInName(b.name).includes(currency));
      const target = candidates.length === 1 ? candidates[0].id
        : candidates.length > 1 ? ""
        : convertible.length === 1 ? `${SWITCH_PREFIX}${convertible[0].id}`
        : convertible.length > 1 ? "" : NEW_BANK;
      return { currency, lines, candidates, convertible, target };
    })
    .sort((a, b) => (a.currency === own ? -1 : b.currency === own ? 1 : b.lines - a.lines || a.currency.localeCompare(b.currency)));
}

/**
 * A bank account's currency can be corrected only while no statement line is stored on it: its lines, balances and
 * reconciliations are all in that currency. (`undefined` = not counted: not allowed.)
 */
export function canChangeBankCurrency(lines: number | undefined): boolean {
  return lines === 0;
}

/** "OCBC IDR operating" → "OCBC USD operating"; a name that does not carry the currency code gets the new one appended. */
export function suggestBankName(openedName: string, fromCurrency: string, toCurrency: string): string {
  const from = ccy(fromCurrency), to = ccy(toCurrency);
  const name = openedName.trim();
  const re = new RegExp(`\\b${from.replace(/[^A-Z]/g, "")}\\b`, "i");
  if (from && re.test(name)) return name.replace(re, to);
  return `${name} ${to}`.trim();
}

/** The unused bank GL account that names the currency ("Bank USD", "OCBC USD"), else NEW_GL: one is created with the bank account. */
export function suggestGlAccount(options: GlOption[], currency: string): string {
  const re = new RegExp(`\\b${ccy(currency).replace(/[^A-Z]/g, "")}\\b`, "i");
  return options.find((o) => o.id !== NEW_GL && re.test(o.name))?.id ?? NEW_GL;
}

/**
 * Code of the GL account created with a new bank account: ten after the highest bank account of the chart
 * (1-1100, 1-1110 → 1-1120), moved up one by one while that code is taken. "1-1100" for a chart without bank accounts.
 */
export function nextBankGlCode(accounts: Array<{ code: string; subtype: string }>): string {
  const used = new Set(accounts.map((a) => a.code));
  const banks = accounts.filter((a) => a.subtype === "bank").map((a) => /^(\d)-(\d{4})$/.exec(a.code)).filter((m): m is RegExpExecArray => m !== null);
  if (banks.length === 0) return bump("1", 1100, used);
  // Bank accounts sit in the asset class: the lowest class digit in use, then its highest number.
  const prefix = banks.map((m) => m[1]).sort()[0];
  const top = Math.max(...banks.filter((m) => m[1] === prefix).map((m) => Number(m[2])));
  return bump(prefix, top + 10, used);
}

function bump(prefix: string, from: number, used: Set<string>): string {
  for (let n = from; n <= 9999; n++) { const code = `${prefix}-${String(n).padStart(4, "0")}`; if (!used.has(code)) return code; }
  throw new Error("No free account code left for a new bank account.");
}
