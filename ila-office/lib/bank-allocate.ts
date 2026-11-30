/**
 * Suggesting the account of an imported bank statement line (accounting team request: "once we import it shall be
 * matched to the chart of accounts and allocated to the right account that already exists").
 *
 * Pure rules, shared by the bank account page, its action and the tests; the store side is
 * lib/bank-allocate-services.ts. A suggestion is always an account that exists and is active in the entity's own
 * chart, whatever that chart is (the standard one or one migrated from QuickBooks); nothing is created. Three signals,
 * the most specific first:
 *
 * 1. **The entity's own statement history.** Lines booked before with the same wording, references and month names
 *    left out ("Management Service September" then "… October"), and the same direction, point to the account they
 *    were booked to.
 * 2. **The other party.** A name the description carries that past journals on the bank accounts booked to one
 *    account most of the time (the salary of the same person, the rent of the same landlord, QuickBooks history
 *    included).
 * 3. **The wording.** Bank charges, interest received and its tax, salaries, BPJS, electricity, internet and phone,
 *    rent: recognised in Indonesian and English, and sent to the account of the chart that is named for it.
 *
 * A suggestion is a proposal: lines are booked only when the user confirms them. "high" means the same wording was
 * always booked to that account; "medium" is everything else.
 */

export interface AllocLine { id: string; description: string; /** Signed: positive = money in. */ amount: number }
export interface AllocAccount { id: string; code: string; name: string; nameId?: string; type: string; subtype?: string; active?: boolean }
/** A statement line booked before: its wording, its direction and the account it went to. */
export interface AllocExample { description: string; amount: number; accountId: string }
/** A counterparty of past bank journals: how many times its money in (or out) was booked to an account. */
export interface AllocName { name: string; in: boolean; accountId: string; count: number }
export interface AllocContext {
  accounts: AllocAccount[];
  examples: AllocExample[];
  names: AllocName[];
  /** Accounts never suggested: the bank account's own GL account, the other bank and cash accounts. */
  exclude?: Iterable<string>;
}
export interface Suggestion { accountId: string; confidence: "high" | "medium"; /** Short reason shown next to the suggestion. */ why: string; signal: "history" | "name" | "wording" }

const MONTHS = "JANUARY FEBRUARY MARCH APRIL MAY JUNE JULY AUGUST SEPTEMBER OCTOBER NOVEMBER DECEMBER JAN FEB MAR APR JUN JUL AUG SEP SEPT OCT NOV DEC JANUARI FEBRUARI MARET MEI JUNI JULI AGUSTUS OKTOBER DESEMBER AGU OKT DES";
const NOISE = new Set(`${MONTHS} THE AND FOR OF TO DAN UNTUK KE DARI BERITA REF NO`.split(" "));

/** The words of a description that describe what it is: upper case, no figures or references, no month names. */
export function wordingOf(description: string): string[] {
  return [...new Set(description.toUpperCase().replace(/[^A-Z0-9]+/g, " ").split(" ").filter((w) => w.length >= 2 && !/\d/.test(w) && !NOISE.has(w)))];
}

/** How alike two wordings are: shared words over all words (0 to 1). */
export function wordingSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const other = new Set(b);
  const shared = a.filter((w) => other.has(w)).length;
  return shared / (a.length + b.length - shared);
}

/** A name as it is looked for inside a description: upper-case words separated by single spaces. */
export function nameKey(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
}

/** A name specific enough to recognise a party by: two words, or one word of six letters or more. */
export function usableName(key: string): boolean {
  const words = key.split(" ").filter(Boolean);
  return words.length >= 2 ? key.length >= 5 : (words[0]?.length ?? 0) >= 6;
}

interface Wording { label: string; /** Direction it applies to. */ in: boolean; test: RegExp; /** The account of the chart named for it. */ account: RegExp; types: string[]; not?: RegExp }

/** Bank wording recognised without history, with the name of the account it belongs to (English and Indonesian charts). */
const WORDINGS: Wording[] = [
  { label: "Tax on interest", in: false, test: /\b(PAJAK|TAX)\b.*\b(BUNGA|INTEREST|JASA GIRO)\b|\b(BUNGA|INTEREST|JASA GIRO)\b.*\b(PAJAK|TAX)\b|^PAJAK( TAX)?$|^TAX$/, account: /tax on (bank )?interest|interest tax|pajak (atas )?(bunga|jasa giro)|final tax|pph final/i, types: ["expense"] },
  { label: "Bank charge", in: false, test: /\b(BIAYA (ADM|ADMIN|ADMINISTRASI|TRANSFER|BULANAN|LAYANAN|KLIRING|RTGS|SKN|MATERAI|BANK)|ADM(IN)? FEE|ADMINISTRATION FEE|MONTHLY FEE|SERVICE CHARGE|BANK CHARGES?|PROVISI|TRANSFER FEE|ANNUAL FEE|BI FAST FEE|BEA MATERAI)\b/, account: /bank (charge|fee|admin|service)|biaya (adm|administrasi|bank)|administrasi bank/i, types: ["expense"] },
  { label: "Interest received", in: true, test: /\b(BUNGA|INTEREST|JASA GIRO|JASA REKENING|BAGI HASIL)\b/, account: /interest|bunga|jasa giro/i, types: ["revenue"], not: /expense|beban/i },
  { label: "BPJS", in: false, test: /\bBPJS\b/, account: /bpjs/i, types: ["liability", "expense"] },
  { label: "Salary", in: false, test: /\b(SALARY|SALARIES|GAJI|PAYROLL|UPAH|THR)\b/, account: /salar|gaji|wages|upah|payroll/i, types: ["expense"], not: /payable|utang/i },
  { label: "Electricity", in: false, test: /\b(PLN|LISTRIK|ELECTRICITY)\b/, account: /electric|listrik|utilit/i, types: ["expense"] },
  { label: "Internet or phone", in: false, test: /\b(TELKOM|TELKOMSEL|INDIHOME|INDOSAT|BIZNET|INTERNET|WIFI)\b/, account: /internet|telecom|telephone|telepon|komunikasi|communication|utilit/i, types: ["expense"] },
  { label: "Rent", in: false, test: /\b(SEWA|RENT|RENTAL)\b/, account: /\brent\b|sewa|lease/i, types: ["expense"], not: /revenue|pendapatan|income/i },
];

function accountFor(w: Wording, accounts: AllocAccount[]): AllocAccount | undefined {
  const named = (a: AllocAccount) => [a.name, a.nameId ?? ""].some((n) => w.account.test(n) && !(w.not?.test(n)));
  // The order of `types` is the order of preference; within a type, the first account by code.
  for (const type of w.types) {
    const hit = accounts.filter((a) => a.type === type && named(a)).sort((x, y) => x.code.localeCompare(y.code))[0];
    if (hit) return hit;
  }
  return undefined;
}

const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`);
/** Share of the evidence an account must hold to be suggested when others compete. */
const MAJORITY = 0.6;
/** How alike a past line must be to count as the same kind of line. */
const SAME_WORDING = 0.75;

/** The account each line most likely belongs to; lines without a clear answer are left out. */
export function suggestAccounts(lines: readonly AllocLine[], ctx: AllocContext): Map<string, Suggestion> {
  const excluded = new Set(ctx.exclude ?? []);
  const usable = ctx.accounts.filter((a) => a.active !== false && !excluded.has(a.id));
  const allowed = new Set(usable.map((a) => a.id));
  const examples = ctx.examples.filter((e) => allowed.has(e.accountId)).map((e) => ({ ...e, words: wordingOf(e.description) })).filter((e) => e.words.length > 0);
  const names = ctx.names.filter((n) => allowed.has(n.accountId) && n.count > 0).map((n) => ({ ...n, key: nameKey(n.name) })).filter((n) => usableName(n.key));
  const out = new Map<string, Suggestion>();
  for (const line of lines) {
    if (!line.amount) continue;
    const moneyIn = line.amount > 0;
    const words = wordingOf(line.description);

    // 1. Lines with the same wording booked before.
    const alike = examples.filter((e) => e.amount > 0 === moneyIn).map((e) => ({ e, score: wordingSimilarity(words, e.words) })).filter((x) => x.score >= SAME_WORDING);
    if (alike.length > 0) {
      const byAccount = new Map<string, { weight: number; count: number; exact: number }>();
      for (const { e, score } of alike) { const v = byAccount.get(e.accountId) ?? { weight: 0, count: 0, exact: 0 }; v.weight += score; v.count++; if (score === 1) v.exact++; byAccount.set(e.accountId, v); }
      const total = [...byAccount.values()].reduce((s, v) => s + v.weight, 0);
      const [accountId, best] = [...byAccount].sort((a, b) => b[1].weight - a[1].weight)[0];
      if (best.weight / total >= MAJORITY) {
        out.set(line.id, { accountId, signal: "history", confidence: byAccount.size === 1 && best.exact > 0 ? "high" : "medium", why: `Same wording booked here ${times(best.count)} before` });
        continue;
      }
    }

    // 2. A party the description names, booked to one account most of the time.
    const text = ` ${nameKey(line.description)} `;
    const found = names.filter((n) => n.in === moneyIn && text.includes(` ${n.key} `));
    if (found.length > 0) {
      // The longest name wins ("PT CONTOH JAYA ABADI" over "CONTOH JAYA"), then its accounts are weighed.
      const longest = Math.max(...found.map((n) => n.key.length));
      const forName = found.filter((n) => n.key.length === longest);
      const total = forName.reduce((s, n) => s + n.count, 0);
      const best = [...forName].sort((a, b) => b.count - a.count)[0];
      if (best.count >= 2 && best.count / total >= MAJORITY) {
        out.set(line.id, { accountId: best.accountId, signal: "name", confidence: "medium", why: `${best.name} was booked here ${times(best.count)}` });
        continue;
      }
    }

    // 3. Bank wording with an account named for it.
    const flat = nameKey(line.description);
    for (const w of WORDINGS) {
      if (w.in !== moneyIn || !w.test.test(flat)) continue;
      const account = accountFor(w, usable);
      if (account) out.set(line.id, { accountId: account.id, signal: "wording", confidence: "medium", why: w.label });
      break;
    }
  }
  return out;
}
