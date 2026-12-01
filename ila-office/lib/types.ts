/**
 * Shared domain model for ILA Office. Every module (CRM, Books, Tax, Payroll) builds against these
 * types, and every record is stored as a JSON document keyed by `id` (see lib/db.ts).
 *
 * Conventions
 * - Money: integer minor units are NOT used. Amounts are plain numbers kept to two decimals in every
 *   currency, rupiah included (bank statements carry IDR cents and the reconciliation needs the exact
 *   amount); only tax amounts and the printed financial statements are whole rupiah (see lib/money.ts).
 *   Foreign-currency documents keep their own `currency` + `fxRate` (units of IDR per 1 unit of the
 *   foreign currency) and the ledger always posts the IDR equivalent.
 * - Dates: ISO `YYYY-MM-DD` strings. Timestamps: ISO 8601 strings. Periods: `YYYY-MM`, `YYYY-Qn`, `YYYY`.
 * - `entityId`: the set of books a record belongs to. ILA itself is an entity (`isOwn: true`); each
 *   client company whose accounting ILA manages is another entity.
 */

// ---------- Core ----------

export type Role = "admin" | "consultant" | "accountant" | "viewer" | "client";
export const ROLES: readonly Role[] = ["admin", "consultant", "accountant", "viewer", "client"];
export const ROLE_LABELS: Record<Role, string> = {
  admin: "Admin (everything)", consultant: "Consultant (clients, read books)", accountant: "Accountant / tax team (books, tax, payroll)", viewer: "Viewer (team, read-only)", client: "Client (own companies only)",
};

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  /** Client users only: the entities (client companies' books) they may see. Team roles see everything. */
  entityIds?: string[];
  passwordHash: string;
  active: boolean;
  createdAt: string;
  lastLoginAt?: string;
  passwordChangedAt?: string;
  /**
   * Two-step sign-in (lib/two-factor.ts, lib/account-security.ts): the authenticator secret, sealed; the recovery
   * codes still unused, hashed; the last 30-second step a code was accepted for (a code never works twice).
   */
  twoFactor?: { secret: string; recoveryHashes: string[]; enabledAt: string; tokenStep?: number };
  /** A setup that was started and not confirmed with a first code yet. */
  twoFactorSetup?: { secret: string; startedAt: string };
  /** Wrong passwords or codes in a row; five lock the account until `lockedUntil`. */
  failedLogins?: number;
  lockedUntil?: string;
}

export const ENTITY_TYPES = ["pt_pma", "pt_pmdn", "pt_perorangan", "cv", "hk_ltd", "ph_opc", "individual", "other"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];
export const ENTITY_TYPE_LABELS: Record<EntityType, string> = {
  pt_pma: "PT PMA (foreign-owned)", pt_pmdn: "PT PMDN (local)", pt_perorangan: "PT Perorangan", cv: "CV",
  hk_ltd: "Hong Kong Limited", ph_opc: "Philippines OPC", individual: "Individual", other: "Other",
};
/** Compact labels for table columns and sub-lines. */
export const ENTITY_TYPE_SHORT: Record<EntityType | "prospect", string> = {
  pt_pma: "PT PMA", pt_pmdn: "PT PMDN", pt_perorangan: "PT Perorangan", cv: "CV", hk_ltd: "HK Ltd", ph_opc: "PH OPC", individual: "Individual", other: "Other", prospect: "Prospect",
};

/** Corporate income tax regime applied when computing the annual return. */
export type TaxRegime = "final_0_5" | "art_31e" | "normal_22" | "hk_profits_tax" | "none";
export const TAX_REGIME_LABELS: Record<TaxRegime, string> = {
  final_0_5: "PPh Final 0.5% (PP 55/2022, turnover < 4.8 bn, grandfathered)",
  art_31e: "Art. 31E reduced rate (turnover ≤ 50 bn)",
  normal_22: "Normal CIT 22%",
  hk_profits_tax: "Hong Kong profits tax (two-tier)",
  none: "No corporate tax (individual / dormant)",
};
/** Compact regime labels for table cells. */
export const TAX_REGIME_SHORT: Record<TaxRegime, string> = { final_0_5: "PPh final 0.5%", art_31e: "Art. 31E", normal_22: "CIT 22%", hk_profits_tax: "HK profits tax", none: "No CIT" };

export interface Entity {
  id: string;
  name: string;
  legalName: string;
  type: EntityType;
  country: string; // ISO-2
  /** ILA's own books. */
  isOwn: boolean;
  npwp?: string;
  nib?: string;
  aktaNumber?: string;
  address?: string;
  city?: string;
  region?: string; // Bali, Lombok, Sumba, Jakarta…
  baseCurrency: string; // "IDR"
  fiscalYearStartMonth: number; // 1 = January
  /** Tax profile. */
  tax: {
    regime: TaxRegime;
    /** Pengusaha Kena Pajak: registered for VAT. */
    pkp: boolean;
    ppnRate: number; // 0.11 or 0.12
    /** Monthly PPh 25 instalment, if any. */
    pph25Monthly?: number;
    /** Local (regional) tax rate on turnover, e.g. 0.10 for PB1 hotel/restaurant, 0.15 spa. */
    localTaxRate?: number;
    /** Must file quarterly LKPM investment reports (every PT PMA, and PMDN above thresholds). */
    lkpm: boolean;
    /** Has employees on payroll (PPh 21 + BPJS obligations). */
    payroll: boolean;
    kppOffice?: string;
    taxRegimeStartYear?: number;
    /** Nama penandatangan printed on bukti potong (C.5). */
    signerName?: string;
  };
  /** NITKU of the head office (NPWP 16 digits + "000000"); derived from the NPWP when empty. */
  nitku?: string;
  /** CRM link: the client company these books belong to. */
  crmCompanyId?: string;
  /** Portal/ops links. */
  driveFolderUrl?: string;
  qboRealmId?: string;
  status: "active" | "dormant" | "closed";
  /** Fixed assets: post last month's depreciation automatically with the daily run (lib/asset-auto.ts). On when undefined. */
  autoDepreciation?: boolean;
  /**
   * Fixed assets: ids of the cost accounts (subtype `fixed_asset`) the accountant keeps outside the asset register
   * (construction in progress, an account followed elsewhere). The take-on of lib/asset-takeon.ts neither offers
   * them nor counts them as missing from the register; reversible from the Assets page.
   */
  assetAccountsOutsideRegister?: string[];
  /** How this entity's invoices look and default (lib/invoice-settings.ts); every field falls back to a default. */
  invoiceSettings?: InvoiceSettings;
  createdAt: string;
  updatedAt?: string;
  attachments?: Attachment[];
}

// ---------- Clients directory (customers, contacts, vendors, price list) ----------

export const REGIONS = ["Bali", "Lombok", "Sumba", "Flores", "Jakarta", "Hong Kong", "Philippines", "Other"] as const;

export interface Contact {
  id: string;
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  whatsapp?: string;
  nationality?: string; // ISO-2
  language?: string; // en, fr, es, ru, id…
  passportNumber?: string;
  passportExpiry?: string;
  dateOfBirth?: string;
  source?: string; // referral, website, instagram, partner…
  ownerUserId?: string;
  /**
   * Name of the API key that entered this contact (lib/clients.ts). A key held to the address on record does not send
   * documents to an address a key entered: a person confirms it by saving the contact, which clears this.
   */
  addedByApiKey?: string;
  companyIds: string[];
  tags: string[];
  notes?: string;
  hubspotId?: string;
  qboCustomerId?: string;
  driveFolderUrl?: string;
  createdAt: string;
  updatedAt?: string;
  attachments?: Attachment[];
}

export type CompanyStatus = "lead" | "active" | "inactive";

export interface Company {
  id: string;
  name: string;
  type: EntityType | "prospect";
  country: string;
  region?: (typeof REGIONS)[number] | string;
  npwp?: string;
  nib?: string;
  aktaNumber?: string;
  address?: string;
  primaryContactId?: string;
  /** Books managed by ILA live in this entity. */
  entityId?: string;
  status: CompanyStatus;
  /** Recurring engagements billed to this client (monthly tax, bookkeeping, payroll…). */
  subscriptions: Array<{ serviceId: string; label: string; amount: number; currency: string; cadence: "monthly" | "quarterly" | "annual"; startedAt: string; endedAt?: string }>;
  ownerUserId?: string;
  driveFolderUrl?: string;
  qboCustomerId?: string;
  hubspotId?: string;
  tags: string[];
  notes?: string;
  createdAt: string;
  updatedAt?: string;
  attachments?: Attachment[];
}

export const SERVICE_CATEGORIES = ["corporate", "visa", "tax_accounting", "payroll_eor", "legal_property", "licensing", "advisory", "disbursement"] as const;
export type ServiceCategory = (typeof SERVICE_CATEGORIES)[number];
export const SERVICE_CATEGORY_LABELS: Record<ServiceCategory, string> = {
  corporate: "Corporate & company secretarial", visa: "Visa & immigration", tax_accounting: "Tax & accounting",
  payroll_eor: "Payroll & employer of record", legal_property: "Legal & property", licensing: "Licensing & permits",
  advisory: "Advisory & consulting", disbursement: "Government fees & disbursements",
};

export type Cadence = "none" | "monthly" | "quarterly" | "annual" | "biennial";

/** Catalogue item. Prices are list prices in IDR; quotes can override and can be issued in USD/EUR. */
export interface ServiceItem {
  id: string;
  code: string;
  category: ServiceCategory;
  name: string;
  description?: string;
  unit: string; // each, per year, per month, per person, per agreement, per class…
  priceIDR: number;
  priceUSD?: number;
  priceEUR?: number;
  cadence: Cadence;
  /** Months until this service must be renewed (commercial address 12, investor KITAS 24, working KITAS 12). */
  renewalMonths?: number;
  /** "out_of_scope" (ILA bills without PPN, QBO tax code 4) or "ppn". */
  taxTreatment: "out_of_scope" | "ppn";
  /** Government fee or third-party cost typically embedded (e.g. USD 1,200 IMTA inside a working KITAS). */
  includesNote?: string;
  active: boolean;
  sortOrder?: number;
}

export const VENDOR_CATEGORIES = ["notary", "kanim", "bkpm", "oss", "pbg", "pupr", "sktt", "sim", "dora", "agent", "bank", "government", "other"] as const;
export interface Vendor {
  id: string;
  name: string;
  category: (typeof VENDOR_CATEGORIES)[number];
  region?: string;
  phone?: string;
  email?: string;
  npwp?: string;
  bankAccount?: string;
  notes?: string;
  active: boolean;
  createdAt: string;
  attachments?: Attachment[];
}

export type ActivityKind = "note" | "call" | "email" | "whatsapp" | "meeting" | "status" | "system";
export interface Activity {
  id: string;
  kind: ActivityKind;
  subject: string;
  body?: string;
  at: string;
  byUserId?: string;
  byName?: string;
  contactId?: string;
  companyId?: string;
  entityId?: string;
}

// ---------- Books (double-entry, per entity) ----------

export type AccountType = "asset" | "liability" | "equity" | "revenue" | "expense";
export const ACCOUNT_SUBTYPES = [
  "cash", "bank", "ar", "other_receivable", "inventory", "prepaid", "prepaid_tax", "fixed_asset", "accum_depr", "other_asset",
  "ap", "tax_payable", "accrued", "customer_deposit", "loan", "other_liability",
  "share_capital", "retained_earnings", "current_earnings", "dividend",
  "sales", "other_income", "fx_gain",
  "cogs", "opex", "payroll", "depreciation", "tax_expense", "fx_loss", "other_expense",
] as const;
export type AccountSubtype = (typeof ACCOUNT_SUBTYPES)[number];

/** Tags that let the tax module find the right accounts without hard-coding codes. */
export type TaxTag =
  | "ppn_output" | "ppn_input" | "pph21_payable" | "pph23_payable" | "pph26_payable" | "pph4_2_payable" | "pph25_prepaid"
  | "pph23_prepaid" | "pph22_prepaid" | "cit_payable" | "bpjs_payable" | "local_tax_payable" | "ar_trade" | "ap_trade"
  | "bank_default" | "sales_default" | "salary_expense" | "bpjs_expense" | "pph21_company_expense" | "cit_expense" | "retained_earnings" | "current_earnings"
  | "fx_gain" | "fx_loss" | "fx_unrealised_gain" | "fx_unrealised_loss" | "suspense";

export interface Account {
  id: string;
  entityId: string;
  code: string; // "1-1100"
  name: string;
  nameId?: string; // Bahasa Indonesia
  type: AccountType;
  subtype: AccountSubtype;
  normalBalance: "debit" | "credit";
  taxTag?: TaxTag;
  parentCode?: string;
  /** Deductible for corporate income tax (fiscal reconciliation). */
  deductible?: boolean;
  /** QuickBooks account this one was mapped from ("Parent:Child" as exported), set by the migration imports. */
  qboName?: string;
  isSystem: boolean;
  active: boolean;
}

/** A supporting document stored in lib/files.ts (Supabase Storage bucket `ila-office`, or ILA_DATA_DIR/files locally). */
export interface Attachment {
  id: string;
  name: string;
  size: number;
  type: string; // MIME type
  /** Storage key: `<entityId>/<docType>/<docId>/<id>-<safe name>` */
  path: string;
  uploadedAt: string;
  byUserId?: string;
  byName?: string;
}

export type JournalSource = "manual" | "invoice" | "bill" | "receipt" | "disbursement" | "bank" | "payroll" | "depreciation" | "withholding" | "opening" | "closing" | "adjustment" | "fx";

export interface JournalLine {
  accountId: string;
  accountCode: string;
  description?: string;
  /** IDR (base currency) amounts; exactly one of debit/credit is non-zero. */
  debit: number;
  credit: number;
  /** Original-currency information when the source document was not in IDR. */
  currency?: string;
  fxAmount?: number;
  fxRate?: number;
  counterpartyId?: string; // contact, company or vendor id
  counterpartyName?: string;
  taxCode?: "ppn" | "none" | "out_of_scope";
}

export interface JournalEntry {
  id: string;
  entityId: string;
  number: string; // JE-2026-0001
  date: string;
  period: string; // YYYY-MM
  memo: string;
  source: JournalSource;
  sourceId?: string;
  lines: JournalLine[];
  status: "draft" | "posted" | "void";
  postedAt?: string;
  voidedAt?: string;
  createdByUserId?: string;
  createdAt: string;
  updatedAt?: string;
  /** Bank accounts on which this entry was ticked as "appears on the statement" (value: reconciliation period). */
  bankCleared?: Record<string, string>;
  /** Previous versions kept when a manual entry is edited in place (newest last). */
  revisions?: Array<{ at: string; byUserId?: string; byName?: string; date: string; memo: string; source: JournalSource; lines: JournalLine[] }>;
  attachments?: Attachment[];
}

export interface AccountingPeriod {
  id: string; // `${entityId}:${period}`
  entityId: string;
  period: string; // YYYY-MM
  locked: boolean;
  lockedByUserId?: string;
  lockedAt?: string;
}

/** A signed-off monthly bank reconciliation (statement balance = books balance after outstanding items). */
export interface BankReconciliation {
  period: string; // YYYY-MM
  endDate: string;
  statementBalance: number;
  ledgerBalance: number;
  difference: number;
  unbookedCount: number;
  unpresentedCount: number;
  note?: string;
  at: string;
  byUserId?: string;
  byName?: string;
}

export interface BankAccount {
  id: string;
  entityId: string;
  accountId: string; // GL account (subtype bank/cash)
  name: string;
  bankName?: string;
  accountNumber?: string;
  currency: string;
  openingBalance?: number;
  openingDate?: string;
  active: boolean;
  /** Made automatically for a bank or cash account that was already in the chart of accounts (lib/bank-from-chart.ts), not typed in by hand. */
  fromChart?: boolean;
  /** Last signed-off reconciliation: items dated on or before this day are settled. */
  reconciledThrough?: string;
  reconciliations?: BankReconciliation[];
}

export interface BankTransaction {
  id: string;
  entityId: string;
  bankAccountId: string;
  date: string;
  description: string;
  /** Signed: positive = money in. In the bank account's currency. */
  amount: number;
  balance?: number;
  reference?: string;
  /** sha-256 of bankAccountId+date+amount+description, used to skip duplicates on re-import. */
  hash: string;
  importBatchId?: string;
  status: "unmatched" | "matched" | "excluded";
  matchedJournalId?: string;
  matchedDocument?: { type: "invoice" | "bill" | "journal" | "transfer"; id: string };
  createdAt: string;
}

export type DocStatus = "draft" | "sent" | "partial" | "paid" | "void";
export type TaxCode = "none" | "ppn" | "out_of_scope";

export interface InvoiceLine {
  id: string;
  serviceId?: string;
  description: string;
  qty: number;
  unitPrice: number;
  /** Revenue of the line, net of PPN. */
  amount: number;
  /** Prices include PPN (`Invoice.pricesIncludeTax`): qty × unit price as printed on the invoice. */
  grossAmount?: number;
  accountId: string; // revenue account
  taxCode: TaxCode;
}

/** Invoice layout and defaults of an entity. Every field is optional: lib/invoice-settings.ts resolves the defaults. */
export interface InvoiceSettings {
  /** Main colour ("#rrggbb"): company name, document title, table header, total. */
  mainColor?: string;
  /** Accent colour ("#rrggbb"): the small labels and the rules. */
  accentColor?: string;
  /** Table header: tinted with the main colour (default) or filled with it. */
  tableHeader?: "tinted" | "solid";
  /** Company logo (PNG or JPEG), stored like an attachment; width and height in pixels. */
  logo?: Attachment & { width?: number; height?: number };
  logoSize?: "small" | "medium" | "large";
  /** The logo already carries the company name: do not print the name beside it. */
  hideCompanyName?: boolean;
  /** Lines under the company name (address, tax number, phone, email); the entity's address and NPWP when undefined. */
  companyDetails?: string;
  /** Document title; "INVOICE" (or "FAKTUR") when empty. */
  title?: string;
  /** Language of the labels printed on the invoice. */
  language?: "en" | "id";
  /** Default for new invoices of a PKP entity: line prices include PPN. */
  pricesIncludeTax?: boolean;
  /** Name of the tax on the invoice: "PPN" (default), "VAT", "VAT (PPN)". */
  taxLabel?: string;
  /** Printed in the totals when no PPN is charged; "Not applicable (non-PKP)" for a non-PKP entity when undefined, nothing when "". */
  noTaxNote?: string;
  /** Payment term for new invoices: days after the invoice date (default 3 working days). */
  dueDays?: number;
  dueDaysKind?: "working" | "calendar";
  /** Print the quantity and unit price columns (default true). */
  showQty?: boolean;
  /** Settlement notes at the bottom of the invoice (bank details, how to pay); built from the bank accounts when undefined. */
  settlementNotes?: string;
  /** Notes prefilled on a new invoice. */
  defaultNotes?: string;
  /** Line at the foot of the page; the company name and address when undefined, nothing when "". */
  footerText?: string;
  /** Signature block at the bottom right. */
  signature?: { show: boolean; name?: string; title?: string };
  /** Text size of the settlement notes and the notes at the bottom of the invoice; "small" when undefined. */
  notesSize?: "xsmall" | "small" | "normal";
  updatedAt?: string;
  updatedByUserId?: string;
}

export interface Invoice {
  id: string;
  entityId: string;
  number: string; // INV-2026-0001
  customer: { type: "company" | "contact" | "other"; id?: string; name: string; email?: string; npwp?: string; address?: string };
  date: string;
  dueDate: string;
  currency: string;
  fxRate: number; // IDR per unit; 1 for IDR
  lines: InvoiceLine[];
  /** Revenue of the lines, net of PPN. */
  subtotal: number;
  /** Discount, net of PPN: subtotal − discount + ppnAmount = total. */
  discount: number;
  ppnAmount: number;
  total: number;
  /** Line prices include PPN: the invoice prints `grossSubtotal`, `grossDiscount` and the PPN contained in the total. */
  pricesIncludeTax?: boolean;
  /** As printed when prices include PPN: lines and discount before the PPN is taken out. */
  grossSubtotal?: number;
  grossDiscount?: number;
  /** PPN base (DPP) after discount; absent on invoices saved before it was stored. */
  taxableBase?: number;
  amountPaid: number;
  status: DocStatus;
  journalId?: string;
  /** e-Faktur number when PKP. */
  fakturNumber?: string;
  qboDocNumber?: string;
  notes?: string;
  paymentInstructions?: string;
  createdAt: string;
  updatedAt?: string;
  sentAt?: string;
  attachments?: Attachment[];
}

/** `pp55`: PPh final 0.5% withheld from an UMKM vendor (PP 55/2022), paid and reported with PPh 4(2). */
export type WithholdingType = "none" | "pph21" | "pph23" | "pph26" | "pph4_2" | "pp55" | "pph15" | "pph22";

export interface BillLine {
  id: string;
  description: string;
  amount: number;
  accountId: string; // expense / asset account
  taxCode: TaxCode;
  withholding: WithholdingType;
  withholdingRate?: number; // 0.02 for PPh 23 services
  withholdingAmount?: number;
  assetId?: string;
}

export interface Bill {
  id: string;
  entityId: string;
  number: string; // BILL-2026-0001
  vendor: { type: "vendor" | "contact" | "company" | "other"; id?: string; name: string; npwp?: string; country?: string };
  vendorInvoiceNumber?: string;
  date: string;
  dueDate: string;
  currency: string;
  fxRate: number;
  lines: BillLine[];
  subtotal: number;
  ppnInput: number;
  withholdingTotal: number;
  total: number; // subtotal + ppnInput
  amountPayable: number; // total - withholdingTotal
  amountPaid: number;
  status: DocStatus;
  journalId?: string;
  fakturNumber?: string;
  qboDocNumber?: string;
  notes?: string;
  createdAt: string;
  updatedAt?: string;
  attachments?: Attachment[];
}

export interface Payment {
  id: string;
  entityId: string;
  kind: "receipt" | "disbursement" | "transfer";
  date: string;
  amount: number; // in `currency`
  currency: string;
  fxRate: number;
  bankAccountId: string;
  toBankAccountId?: string; // transfers
  invoiceId?: string;
  billId?: string;
  journalId?: string;
  bankTransactionId?: string;
  reference?: string;
  method?: "transfer" | "cash" | "card" | "other";
  notes?: string;
  createdAt: string;
  /** Receipts on an invoice: the number of the payment receipt given to the client (RCP-2026-0001), and when and to whom it was last emailed. */
  receiptNumber?: string;
  receiptSentAt?: string;
  receiptSentTo?: string;
  /**
   * Money paid or received outside invoices and bills (bank charges, loan repayments, capital contributions,
   * interest income…): `kind` is "disbursement" (expense) or "receipt" (deposit) with no billId/invoiceId, the
   * counter accounts come from `lines` (amounts in `currency`), and `payee` names the other party.
   */
  payee?: string;
  memo?: string;
  lines?: Array<{ accountId: string; description?: string; amount: number }>;
  status?: "posted" | "void";
  voidedAt?: string;
  createdByUserId?: string;
  /** An expense or deposit edited after it was posted (lib/money-moves.ts `updateMoneyMove`); the earlier versions are on its journal entry's `revisions`. */
  updatedAt?: string;
  updatedByUserId?: string;
  attachments?: Attachment[];
}

/** Indonesian fiscal depreciation groups (UU PPh art. 11). */
export type FiscalAssetGroup = "group1" | "group2" | "group3" | "group4" | "building_permanent" | "building_non_permanent" | "land";
export const FISCAL_ASSET_GROUPS: Record<FiscalAssetGroup, { label: string; usefulLifeYears: number; straightLineRate: number; decliningRate: number }> = {
  group1: { label: "Group I (computers, phones, furniture) 4 y", usefulLifeYears: 4, straightLineRate: 0.25, decliningRate: 0.5 },
  group2: { label: "Group II (vehicles, machinery) 8 y", usefulLifeYears: 8, straightLineRate: 0.125, decliningRate: 0.25 },
  group3: { label: "Group III 16 y", usefulLifeYears: 16, straightLineRate: 0.0625, decliningRate: 0.125 },
  group4: { label: "Group IV 20 y", usefulLifeYears: 20, straightLineRate: 0.05, decliningRate: 0.1 },
  building_permanent: { label: "Permanent building 20 y", usefulLifeYears: 20, straightLineRate: 0.05, decliningRate: 0 },
  building_non_permanent: { label: "Non-permanent building 10 y", usefulLifeYears: 10, straightLineRate: 0.1, decliningRate: 0 },
  land: { label: "Land (not depreciated)", usefulLifeYears: 0, straightLineRate: 0, decliningRate: 0 },
};

export interface FixedAsset {
  id: string;
  entityId: string;
  name: string;
  assetAccountId: string;
  accumDeprAccountId: string;
  deprExpenseAccountId: string;
  acquisitionDate: string;
  cost: number;
  salvageValue: number;
  fiscalGroup: FiscalAssetGroup;
  method: "straight_line" | "declining_balance";
  usefulLifeMonths: number;
  accumulatedDepreciation: number;
  /** Last period (YYYY-MM) for which depreciation was posted. */
  depreciatedThrough?: string;
  disposedAt?: string;
  disposalProceeds?: number;
  status: "active" | "fully_depreciated" | "disposed";
  billId?: string;
  /**
   * Automatic registration (lib/asset-auto.ts): the posted journal and the line in it (a debit on a fixed-asset
   * account) this asset was created from, plus the expense (`Payment`) behind it when there is one. `billId` is
   * set the same way for a bill.
   */
  sourceJournalId?: string;
  sourceLineIndex?: number;
  paymentId?: string;
  /** Registered automatically and not yet confirmed by an accountant (fiscal group, useful life, accounts): not depreciated and not disposable until it is. */
  needsReview?: boolean;
  /**
   * Take-on (lib/asset-takeon.ts): the asset was already in the ledger (QuickBooks history, opening balances) and was
   * brought into the register from there. The schedule continues from what the previous books had depreciated
   * (`depreciationSchedule` in lib/ledger.ts) instead of starting again at the acquisition date.
   */
  takeOn?: {
    /** Accumulated depreciation the ledger already carried for this asset when it was brought in (IDR). */
    accumulated: number;
    /** Last month (YYYY-MM) depreciated in the previous books; undefined = never depreciated, the schedule starts at the acquisition month. */
    through?: string;
    /** "line": one purchase line of the ledger (`sourceJournalId` + `sourceLineIndex`); "account": the balance of the whole cost account. */
    mode: "line" | "account";
    /** When it was brought in (ISO timestamp), and by whom when a user did it. */
    at: string;
    byUserId?: string;
  };
  disposalJournalId?: string;
  /** Result of the sale or disposal in IDR: proceeds − net book value after catch-up depreciation. Positive = gain, negative = loss. */
  disposalGainLoss?: number;
  notes?: string;
  createdAt: string;
  attachments?: Attachment[];
}

// ---------- Tax & payroll (per entity) ----------

export const PTKP_STATUSES = ["TK/0", "TK/1", "TK/2", "TK/3", "K/0", "K/1", "K/2", "K/3"] as const;
export type PtkpStatus = (typeof PTKP_STATUSES)[number];

export type PayrollTaxMethod = "gross" | "nett" | "grossup";
export const PAYROLL_TAX_METHODS: readonly PayrollTaxMethod[] = ["gross", "nett", "grossup"];
export const PAYROLL_TAX_METHOD_LABELS: Record<PayrollTaxMethod, string> = { gross: "Gross · employee bears PPh 21", nett: "Nett · company bears PPh 21", grossup: "Gross-up · company pays a taxable tax allowance" };

export interface Employee {
  id: string;
  entityId: string;
  name: string;
  nik?: string;
  npwp?: string;
  email?: string;
  position?: string;
  ptkpStatus: PtkpStatus;
  isForeign: boolean;
  passportNumber?: string;
  bpjsKesehatanNumber?: string;
  bpjsKetenagakerjaanNumber?: string;
  bpjs: { kesehatan: boolean; jht: boolean; jp: boolean; jkk: boolean; jkm: boolean; jkkRiskClass: 1 | 2 | 3 | 4 | 5 };
  /**
   * Who bears PPh 21 (default "gross"): gross = deducted from the employee's pay; nett = paid by the company on top
   * (booked as a non-deductible expense, not added to the employee's income); grossup = the company pays a tax
   * allowance (tunjangan PPh 21) that is itself taxable, so the employee's net equals the agreed pay.
   */
  taxMethod?: PayrollTaxMethod;
  /** The company pays the employee's own BPJS share as a taxable allowance (the deduction still appears on the slip). */
  bpjsAllowance?: { kesehatan: boolean; jht: boolean; jp: boolean };
  /** Fixed wage reported to BPJS when the actual salary fluctuates; empty = basic salary + fixed allowances. */
  bpjsWageBase?: number;
  basicSalary: number;
  allowances: Array<{ name: string; amount: number; taxable: boolean }>;
  /** Fixed monthly deductions (loan repayment, etc.). */
  deductions: Array<{ name: string; amount: number }>;
  bankName?: string;
  bankAccountNumber?: string;
  joinDate: string;
  endDate?: string;
  contractType: "pkwtt" | "pkwt" | "freelance";
  active: boolean;
  createdAt: string;
  attachments?: Attachment[];
}

export interface PayslipLine {
  employeeId: string;
  employeeName: string;
  ptkpStatus: PtkpStatus;
  basicSalary: number;
  allowances: number;
  overtime: number;
  bonus: number;
  gross: number;
  /** Payroll tax method applied to this line (missing on runs computed before the option existed: gross). */
  taxMethod?: PayrollTaxMethod;
  /** Employee BPJS shares paid by the company as a taxable allowance (part of gross). */
  bpjsAllowance?: number;
  /** Tunjangan PPh 21 under the gross-up method (part of gross and of the PPh 21 base). */
  taxAllowance?: number;
  /** Employer contributions (cost to company, part of PPh 21 gross-up base where applicable). */
  employer: { bpjsKesehatan: number; jht: number; jp: number; jkk: number; jkm: number };
  /** Employee contributions (deducted from pay). */
  employee: { bpjsKesehatan: number; jht: number; jp: number };
  /** PPh 21: monthly TER (PP 58/2023) Jan–Nov, annual progressive true-up in December / on termination. */
  pph21: {
    method: "ter" | "annual"; terCategory?: "A" | "B" | "C"; rate?: number; base: number;
    /** Tax for the month (what is remitted). */
    amount: number;
    /** Part deducted from the employee's pay (gross and gross-up: `amount`; nett: 0). Missing = `amount`. */
    deducted?: number;
    /** Part paid by the company on top of the salary (nett: `amount`). Missing = 0. */
    borneByCompany?: number;
  };
  otherDeductions: number;
  netPay: number;
  notes?: string;
}

export interface PayrollRun {
  id: string;
  entityId: string;
  period: string; // YYYY-MM
  payDate: string;
  lines: PayslipLine[];
  totals: { gross: number; pph21: number; employerBpjs: number; employeeBpjs: number; netPay: number; costToCompany: number; taxAllowance?: number; bpjsAllowance?: number; pph21Company?: number };
  status: "draft" | "approved" | "paid";
  journalId?: string;
  approvedByUserId?: string;
  /** Who approved when it was not a user: the name of the API key (lib/bot-tools-office.ts). */
  approvedByName?: string;
  approvedAt?: string;
  paidAt?: string;
  createdAt: string;
  updatedAt?: string;
  attachments?: Attachment[];
}

export type WithholdingSlipType = "pph21" | "pph23" | "pph26" | "pph4_2" | "pph15" | "pph22";

/** Bukti potong: a withholding certificate issued to a counterparty (unified e-Bupot). */
export interface WithholdingSlip {
  id: string;
  entityId: string;
  type: WithholdingSlipType;
  number: string; // BP-2026-0001
  period: string; // YYYY-MM
  date: string;
  counterparty: { name: string; npwp?: string; nik?: string; country?: string; address?: string; id?: string; /** Nomor Identitas Tempat Kegiatan Usaha (NPWP 16 digits + 6-digit branch). */ nitku?: string };
  objectCode: string; // DJP income type code, e.g. 24-104-02 (jasa manajemen)
  objectLabel: string;
  description?: string;
  /** Penghasilan bruto. Equals `baseAmount` unless the object has a deemed DPP (PPh 21 non-employees: 50%). */
  grossAmount?: number;
  /** DPP as a percentage of gross (100 unless deemed). */
  dppPercent?: number;
  baseAmount: number; // DPP
  rate: number;
  taxAmount: number;
  /** Treaty relief applied (PPh 26) with DGT form on file. */
  treatyApplied?: boolean;
  /** Jenis fasilitas on the bukti potong: none, SKB (exemption certificate), DTP (borne by government), P3B (treaty). */
  facility?: WithholdingFacility;
  /** Dokumen dasar pemotongan (B.8/B.9 on the form). */
  document?: { type: WithholdingDocumentType; number?: string; date?: string };
  /** Status bukti pemotongan: normal or pembetulan (correction of an earlier slip). */
  correction?: boolean;
  /** PPh 21 slips: the recipient's PTKP status (Coretax StatusTaxExemption), default TK/0. */
  ptkpStatus?: PtkpStatus;
  /** Number assigned by Coretax once the slip is filed (printed as NOMOR when present). */
  coretaxNumber?: string;
  billId?: string;
  payrollRunId?: string;
  status: "draft" | "issued" | "reported";
  ntpn?: string;
  createdAt: string;
  attachments?: Attachment[];
}

export type WithholdingFacility = "none" | "skb" | "dtp" | "p3b";
export const WITHHOLDING_FACILITY_LABELS: Record<WithholdingFacility, string> = { none: "Tanpa Fasilitas", skb: "SKB (Surat Keterangan Bebas)", dtp: "PPh Ditanggung Pemerintah", p3b: "P3B / tax treaty (DGT form)" };
export type WithholdingDocumentType = "invoice" | "surat_tagihan" | "faktur_pajak" | "kontrak" | "bukti_pembayaran" | "lainnya";
export const WITHHOLDING_DOCUMENT_TYPES: readonly WithholdingDocumentType[] = ["invoice", "surat_tagihan", "faktur_pajak", "kontrak", "bukti_pembayaran", "lainnya"];
export const WITHHOLDING_DOCUMENT_LABELS: Record<WithholdingDocumentType, string> = { invoice: "Invoice", surat_tagihan: "Surat Tagihan", faktur_pajak: "Faktur Pajak", kontrak: "Kontrak / perjanjian", bukti_pembayaran: "Bukti Pembayaran", lainnya: "Lainnya" };

export interface VatTransaction {
  id: string;
  entityId: string;
  direction: "output" | "input";
  date: string;
  period: string;
  counterparty: { name: string; npwp?: string; id?: string };
  fakturNumber?: string;
  dpp: number;
  ppn: number;
  rate: number;
  creditable: boolean;
  invoiceId?: string;
  billId?: string;
  notes?: string;
  createdAt: string;
}

export const OBLIGATION_TYPES = [
  "bookkeeping", "pph21", "pph23", "pph26", "pph4_2", "pph25", "ppn", "local_tax", "bpjs", "payroll",
  "lkpm", "spt_badan", "spt_op", "gms", "annual_report", "pph_final_umkm", "other",
] as const;
export type ObligationType = (typeof OBLIGATION_TYPES)[number];
export const OBLIGATION_LABELS: Record<ObligationType, string> = {
  bookkeeping: "Monthly bookkeeping", pph21: "PPh 21 (employee withholding)", pph23: "PPh 23 (services withholding)",
  pph26: "PPh 26 (non-resident withholding)", pph4_2: "PPh 4(2) final (rent, construction, UMKM)", pph25: "PPh 25 instalment",
  ppn: "PPN (VAT) return", local_tax: "Regional tax (PB1 / PBJT)", bpjs: "BPJS contributions", payroll: "Payroll",
  lkpm: "LKPM investment report (BKPM/OSS)", spt_badan: "Annual corporate income tax return (SPT Badan)",
  spt_op: "Annual personal income tax return (SPT OP)", gms: "Annual general meeting (RUPS)", annual_report: "Annual financial statement submission",
  pph_final_umkm: "PPh final 0.5% (PP 55) monthly", other: "Other",
};

export const OBLIGATION_STATUSES = ["not_started", "data_requested", "data_received", "in_preparation", "awaiting_approval", "paid", "reported", "nil", "late"] as const;
export type ObligationStatus = (typeof OBLIGATION_STATUSES)[number];
export const OBLIGATION_STATUS_LABELS: Record<ObligationStatus, string> = {
  not_started: "Not started", data_requested: "Data requested", data_received: "Data received", in_preparation: "In preparation",
  awaiting_approval: "Awaiting client approval", paid: "Paid", reported: "Reported", nil: "Nil return", late: "Late",
};

/** One row of the compliance calendar (replaces the monthly tabs of the "Client List Tax and Accounting" sheet). */
export interface TaxObligation {
  id: string; // `${entityId}:${type}:${period}`
  entityId: string;
  type: ObligationType;
  period: string; // YYYY-MM, YYYY-Qn or YYYY
  label: string;
  dataDue?: string; // client must send data (ILA: by the 3rd/5th)
  paymentDue?: string;
  reportDue: string;
  status: ObligationStatus;
  amount?: number;
  assigneeUserId?: string;
  ntpn?: string;
  paidAt?: string;
  reportedAt?: string;
  notes?: string;
  generated: boolean;
  updatedAt?: string;
  attachments?: Attachment[];
}

// ---------- Imports & misc ----------

export interface ImportBatch {
  id: string;
  kind: "hubspot_contacts" | "qbo_customers" | "qbo_invoices" | "qbo_accounts" | "qbo_trial_balance" | "qbo_journal" | "qbo_bills" | "qbo_vendors" | "bank_csv" | "other";
  entityId?: string;
  fileName: string;
  rows: number;
  inserted: number;
  skipped: number;
  /** Bank statements: lines already stored whose amount was corrected to the statement's exact figure (rupiah cents restored on a re-import). */
  updated?: number;
  errors: string[];
  /** What `inserted` is made of, per record type (`books`: sets of books created for imported client companies). */
  counts?: ImportCounts;
  byUserId?: string;
  createdAt: string;
  attachments?: Attachment[];
}

export type ImportCounts = Partial<Record<"companies" | "contacts" | "vendors" | "accounts" | "accountsMapped" | "journals" | "invoices" | "bills" | "books", number>>;

/**
 * One company's migration from QuickBooks (Settings → Import → Migrate a company), stored in `settings` under
 * `qbo_migration:<entityId>`: the files imported so far, what they wrote, and the last comparison of the app's
 * trial balance with the QuickBooks one. The QuickBooks trial balance is kept so the check can be run again later.
 */
export interface QboMigration {
  entityId: string;
  status: "in_progress" | "checked_ok" | "differences";
  files: Array<{ name: string; kind: string; rows: number; from?: string; to?: string; at: string; byUserId?: string; byName?: string }>;
  counts: { accountsCreated: number; accountsMapped: number; journalEntries: number; openingEntries: number; invoices: number; bills: number; vendors: number; customers: number };
  /** QuickBooks trial balance the books are checked against (debit / credit per QuickBooks account). */
  trialBalance?: { fileName: string; asOf: string; from?: string; rows: Array<{ account: string; debit: number; credit: number }> };
  lastCheck?: {
    at: string; byUserId?: string; asOf: string;
    /** First day income and expense accounts are summed from (QuickBooks shows the financial year to date); empty = since the first entry. */
    plFrom?: string;
    accounts: number; differences: number; qboDebit: number; qboCredit: number; appDebit: number; appCredit: number;
  };
  updatedAt: string;
}

export interface Counter {
  id: string; // `${scope}:${prefix}:${year}`
  value: number;
}

export interface Setting {
  id: string; // key
  value: unknown;
  updatedAt: string;
}

/**
 * A Bank Indonesia reference rate (kurs transaksi) for one currency and one calendar day, cached by lib/fx.ts.
 * `date` is the day that was looked up and `rateDate` the day BI published the rate (the previous working day for a
 * weekend or holiday). Buy, sell and mid are IDR per ONE unit of the currency (BI quotes JPY per 100: already divided).
 */
export interface FxRate {
  id: string; // "bi:USD:2026-10-30"
  source: "bi";
  currency: string;
  date: string;
  rateDate: string;
  buy: number;
  sell: number;
  mid: number;
  /** BI's quotation unit (1, or 100 for JPY). */
  units: number;
  fetchedAt: string;
}

// ---------- Recurring transactions ----------

export type RecurringKind = "invoice" | "bill" | "expense" | "deposit" | "journal";
export type RecurringFrequency = "weekly" | "monthly" | "quarterly" | "semiannual" | "annual";
export const RECURRING_FREQUENCY_LABELS: Record<RecurringFrequency, string> = { weekly: "Every week", monthly: "Every month", quarterly: "Every quarter", semiannual: "Every six months", annual: "Every year" };

/** One execution of a template: the document it produced (or the reason it could not), dated `date`. */
export interface RecurringRun { date: string; at: string; docId?: string; journalId?: string; number?: string; error?: string }

/**
 * A document repeated on a schedule (lib/recurring.ts for the dates, lib/recurring-services.ts for the posting). Made
 * from an existing invoice, bill, expense, deposit or manual journal with "Make recurring"; the daily cron and the
 * "Run due now" button create every occurrence dated on or before today, then move `nextDate` forward.
 */
export interface RecurringTemplate {
  id: string; entityId: string; kind: RecurringKind; name: string;
  frequency: RecurringFrequency; /** Day of month the document is dated (1-31, clamped to the month); weekly uses the start date's weekday. */ dayOfMonth?: number;
  startDate: string; nextDate: string; endDate?: string; status: "active" | "paused" | "ended";
  /** Invoices and bills: post immediately (true) or create as draft (false). Expenses, deposits and journals always post. */ autoPost: boolean;
  /** Days after the document date for the due date (invoices, bills). */ dueDays?: number;
  /** The document to repeat, in the shape of the matching input type (lib/books.ts InvoiceInput / BillInput, lib/money-moves.ts MoneyMoveInput, or { memo, source, lines } for journals), without dates. */ payload: unknown;
  /** Document the template was made from. */ sourceDocId?: string;
  runs: RecurringRun[]; lastRunAt?: string; createdByUserId?: string; createdAt: string; updatedAt?: string;
}

// ---------- Audit trail ----------

export const AUDIT_ACTIONS = ["create", "update", "delete", "post", "void", "approve", "pay", "lock", "unlock", "import"] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/**
 * One line of the audit trail: who did what to which record, and when. Written by lib/db.ts after every successful
 * write (rules in lib/audit.ts), never edited afterwards. `counters`, `settings`, `fx_rates` and the log itself are
 * not recorded, and secret fields (password hashes…) never appear in `changes` or `summary`.
 */
export interface AuditEntry {
  id: string;
  at: string; // ISO timestamp
  userId?: string;
  /** The signed-in user's name, a job name ("Recurring job"), or "System" outside a request (seed, scripts, cron). */
  userName: string;
  userEmail?: string;
  entityId?: string;
  table: Table;
  /** Id of the record; empty on a bulk entry (`count` rows written in one call). */
  docId: string;
  action: AuditAction;
  /** Human reference: journal / invoice / bill number, name, period… or "37 journal entries" on a bulk entry. */
  label: string;
  /** One line, e.g. "status draft → posted · total 1,500,000 → 1,750,000". */
  summary?: string;
  /** Scalar fields with their values (stringified, truncated to ~120 characters); arrays and nested objects by name only. */
  changes?: Array<{ field: string; from?: string; to?: string }>;
  /** Bulk writes: number of rows. */
  count?: number;
}

// ---------- AI visibility ----------

/** The AI assistants the visibility module can question. Each one runs only when its API key is configured. */
export const AI_ENGINES = ["chatgpt", "claude", "gemini", "perplexity"] as const;
export type AiEngine = (typeof AI_ENGINES)[number];
export const AI_ENGINE_LABELS: Record<AiEngine, string> = { chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini", perplexity: "Perplexity" };

export interface VisibilityCompetitor {
  name: string;
  /** Other spellings the assistants use ("InCorp", "Cekindo"). */
  aliases?: string[];
  /** Bare host names ("emerhub.com"). A citation on one of them counts for this competitor. */
  domains: string[];
}

/** Stored in `settings` under the id "visibility" (lib/visibility/config.ts). */
export interface VisibilityConfig {
  brandName: string;
  brandAliases: string[];
  /** ILA's own host names, without scheme or "www.". */
  domains: string[];
  /** What ILA sells and to whom: given to Claude when it suggests prompts and drafts articles. */
  description: string;
  competitors: VisibilityCompetitor[];
}

/** A buyer question asked to every assistant on each run. */
export interface VisibilityPrompt {
  id: string;
  text: string;
  topic?: string;
  active: boolean;
  createdAt: string;
}

export interface VisibilityCitation { url: string; title?: string; domain: string }

/** One assistant's answer to one prompt in one run. The id is `${runId}:${promptId}:${engine}` so a retry overwrites. */
export interface VisibilityAnswer {
  id: string;
  runId: string;
  promptId: string;
  engine: AiEngine;
  model: string;
  askedAt: string;
  text: string;
  citations: VisibilityCitation[];
  /** ILA named in the answer text. */
  brandMentioned: boolean;
  /** One of ILA's domains among the cited sources. */
  brandCited: boolean;
  /** Competitor names found in the text or among the citations, in order of first appearance. */
  competitors: string[];
  /** Only when the brand is mentioned. */
  sentiment?: "positive" | "neutral" | "negative";
  sentimentNote?: string;
  /** The call failed: the answer is kept so the run can finish, and left out of every metric. */
  error?: string;
}

export interface VisibilityRunSummary { answers: number; errors: number; visibility: number; shareOfVoice: number; positive: number | null }

/** One pass over every active prompt and every configured assistant (lib/visibility/run.ts). */
export interface VisibilityRun {
  id: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "done";
  promptIds: string[];
  engines: AiEngine[];
  /** Filled in when the run completes; the trend on the overview reads it. */
  summary?: VisibilityRunSummary;
  startedBy?: string;
}

export interface VisibilityAuditCheck { id: string; label: string; status: "pass" | "warn" | "fail"; detail: string; fix?: string }
export interface VisibilityAuditPage {
  url: string; status: number; ms: number; title?: string; description?: string; h1?: string; canonical?: string;
  noindex: boolean; words: number; schemaTypes: string[]; error?: string;
}
/** A crawl of ILA's public site as an AI crawler sees it (lib/visibility/audit.ts). */
export interface VisibilityAudit {
  id: string;
  domain: string;
  createdAt: string;
  score: number;
  checks: VisibilityAuditCheck[];
  /** Whether robots.txt lets each AI crawler in, and what the server answers to its user agent. */
  bots: Array<{ agent: string; owner: string; allowed: boolean; httpStatus?: number }>;
  pages: VisibilityAuditPage[];
}

/** An article drafted to answer a prompt where ILA is missing. Always a draft for a consultant to check. */
export interface VisibilityArticle {
  id: string;
  promptId?: string;
  question: string;
  title: string;
  metaDescription?: string;
  markdown: string;
  sources: VisibilityCitation[];
  status: "draft" | "published";
  publishedUrl?: string;
  createdAt: string;
  createdBy?: string;
}

/** Table registry: every collection stored by lib/db.ts. */
export type TableMap = {
  users: User;
  entities: Entity;
  contacts: Contact;
  companies: Company;
  services: ServiceItem;
  vendors: Vendor;
  activities: Activity;
  accounts: Account;
  journal_entries: JournalEntry;
  periods: AccountingPeriod;
  bank_accounts: BankAccount;
  bank_transactions: BankTransaction;
  invoices: Invoice;
  bills: Bill;
  payments: Payment;
  fixed_assets: FixedAsset;
  employees: Employee;
  payroll_runs: PayrollRun;
  withholding_slips: WithholdingSlip;
  vat_transactions: VatTransaction;
  tax_obligations: TaxObligation;
  import_batches: ImportBatch;
  counters: Counter;
  settings: Setting;
  fx_rates: FxRate;
  recurring_templates: RecurringTemplate;
  audit_log: AuditEntry;
  visibility_prompts: VisibilityPrompt;
  visibility_runs: VisibilityRun;
  visibility_answers: VisibilityAnswer;
  visibility_audits: VisibilityAudit;
  visibility_articles: VisibilityArticle;
};
export type Table = keyof TableMap;
export const TABLES = [
  "users", "entities", "contacts", "companies", "services", "vendors", "activities",
  "accounts", "journal_entries", "periods", "bank_accounts", "bank_transactions", "invoices", "bills", "payments", "fixed_assets",
  "employees", "payroll_runs", "withholding_slips", "vat_transactions", "tax_obligations", "import_batches", "counters", "settings", "fx_rates", "recurring_templates", "audit_log",
  "visibility_prompts", "visibility_runs", "visibility_answers", "visibility_audits", "visibility_articles",
] as const satisfies readonly Table[];
