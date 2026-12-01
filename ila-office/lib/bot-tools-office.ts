/**
 * The rest of the office work a key that works as an administrator can do (lib/bot-tools.ts holds the books and the
 * bank): payroll, the tax calendar and its filings, withholding slips, the VAT register, the fixed asset register,
 * and transfers between bank accounts. Reading tools are open to a key that reads.
 *
 * As everywhere, a tool calls the service the page calls, so the page's rules hold: a payroll run is approved once,
 * an asset with depreciation posted keeps its schedule, a locked period refuses. Where a program retrying would make
 * a second record (an employee, a withholding slip, an asset), the tool refuses and gives the id of the first.
 */
import { z } from "zod";
import { db } from "./db";
import { autoDepreciationOn, defaultDeprExpenseAccount, pairedAccumAccount } from "./asset-auto";
import { company, day, limit, lower, month, oneAccount, oneBank, oneBill, oneEntity, tool, rateOn, type BotTool } from "./bot-kit";
import { BotError } from "./bot-api";
import { createAsset, deleteAsset, disposeAsset, entityAccounts, linkBankTransaction, runDepreciation, transfer, updateAsset } from "./books";
import { lastDayOfMonth, periodOf, todayISO } from "./dates";
import { netBookValue } from "./ledger";
import { roundMoney } from "./money";
import { employeeTotal, employerTotal, pphDeducted, type LineOverride } from "./payroll";
import { approveRun, createRun, deleteDraftRun, markRunPaid, previewRun, recalculateRun } from "./payroll-services";
import { isOverdue } from "./tax/calendar";
import { createSlip, ensureObligations, ppnRegisterForEntity, updateObligation, type ObligationPatch } from "./tax/services";
import { defaultObjectCode, withholdingObject } from "./tax/withholding";
import { OBLIGATION_LABELS, OBLIGATION_STATUSES, OBLIGATION_TYPES, PTKP_STATUSES, type BankTransaction, type Employee, type Entity, type FixedAsset, type PayrollRun, type PayslipLine, type TaxObligation, type VatTransaction, type WithholdingSlip } from "./types";

const same = (a: string | undefined, b: string | undefined) => lower(a).replace(/\s+/g, " ") === lower(b).replace(/\s+/g, " ");
const clean = (v: string | undefined, max: number) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, max) || undefined;
const digits = (v: string | undefined) => (v ?? "").replace(/\D/g, "");

/** One record of a list by id or exact name, else by part of the name; none or several is a refusal the model can act on. */
function oneOf<T extends { id: string }>(rows: T[], ref: string, nameOf: (r: T) => string, what: string, where: string, extra: (r: T) => boolean = () => false): T {
  const wanted = lower(ref);
  const exact = rows.filter((r) => r.id === ref || lower(nameOf(r)) === wanted || extra(r));
  const found = exact.length ? exact : rows.filter((r) => lower(nameOf(r)).includes(wanted));
  if (found.length === 0) throw new BotError(`No ${what} "${ref}" in ${where}.`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several ${what}s: ${found.slice(0, 8).map(nameOf).join(", ")}. Give the full name or the id.`, 409);
  return found[0];
}

// ---------- Payroll ----------

const oneEmployee = async (e: Entity, ref: string) => oneOf(await db.list("employees", { where: { entityId: e.id } }), ref, (x) => x.name, "employee", `${e.name} (see search_records with kind employees)`, (x) => Boolean(x.nik) && digits(x.nik) === digits(ref) && digits(ref).length >= 8);

async function oneRun(e: Entity, period: string): Promise<PayrollRun> {
  const run = (await db.list("payroll_runs", { where: { entityId: e.id, period } }))[0];
  if (!run) throw new BotError(`${e.name} has no payroll run for ${period} (see search_records with kind payroll_runs, or create_payroll_run).`, 404);
  return run;
}

const adjustments = z.array(z.object({ employee: z.string().min(1).max(120).describe("Employee name or id."), overtime: z.number().min(0).optional(), bonus: z.number().min(0).optional().describe("Bonus or THR of the month."), notes: z.string().max(300).optional() })).max(200).optional()
  .describe("What differs this month, per employee. Everything else comes from the employee's record.");

async function overridesOf(e: Entity, given: z.infer<typeof adjustments>, start: Record<string, LineOverride> = {}): Promise<Record<string, LineOverride>> {
  const out = { ...start };
  if (!given?.length) return out;
  const employees = await db.list("employees", { where: { entityId: e.id } });
  for (const a of given) {
    const who = oneOf(employees, a.employee, (x) => x.name, "employee", e.name);
    out[who.id] = { ...out[who.id], ...(a.overtime !== undefined ? { overtime: a.overtime } : {}), ...(a.bonus !== undefined ? { bonus: a.bonus } : {}), ...(a.notes !== undefined ? { notes: a.notes.trim() || undefined } : {}) };
  }
  return out;
}

const slipOf = (l: PayslipLine) => ({ employee: l.employeeName, employeeId: l.employeeId, basicSalary: l.basicSalary, allowances: l.allowances, overtime: l.overtime, bonus: l.bonus, gross: l.gross, pph21: l.pph21.amount, pph21DeductedFromPay: pphDeducted(l), bpjsEmployee: employeeTotal(l), bpjsEmployer: employerTotal(l), otherDeductions: l.otherDeductions, netPay: l.netPay, notes: l.notes });
const runOf = (e: Entity, r: Pick<PayrollRun, "period" | "lines" | "totals"> & Partial<PayrollRun>) => ({ company: e.name, id: r.id, month: r.period, payDate: r.payDate, status: r.status, currency: "IDR", totals: r.totals, employees: r.lines.length, payslips: r.lines.map(slipOf) });

const employeeShape = {
  nik: z.string().max(30).optional().describe("Identity card number (NIK)."), npwp: z.string().max(40).optional(), email: z.string().max(254).optional(), position: z.string().max(80).optional(),
  ptkpStatus: z.enum(PTKP_STATUSES).optional().describe("Tax-free allowance status: TK/0 single no dependant … K/3 married three dependants (TK/0 by default)."),
  isForeign: z.boolean().optional().describe("Foreign employee (TKA)."), passportNumber: z.string().max(30).optional(), bpjsKesehatanNumber: z.string().max(30).optional(), bpjsKetenagakerjaanNumber: z.string().max(30).optional(),
  bpjs: z.object({ kesehatan: z.boolean().optional(), jht: z.boolean().optional(), jp: z.boolean().optional(), jkk: z.boolean().optional(), jkm: z.boolean().optional(), jkkRiskClass: z.number().int().min(1).max(5).optional() }).optional().describe("BPJS programmes the employee is enrolled in (all, at risk class 1, by default)."),
  taxMethod: z.enum(["gross", "nett", "grossup"]).optional().describe("Who bears PPh 21: gross = deducted from pay (default); nett = paid by the company on top; grossup = a taxable tax allowance so the net equals the agreed pay."),
  bpjsPaidByCompany: z.object({ kesehatan: z.boolean().optional(), jht: z.boolean().optional(), jp: z.boolean().optional() }).optional().describe("The company pays the employee's own BPJS share as a taxable allowance."),
  bpjsWageBase: z.number().min(0).optional().describe("Fixed wage reported to BPJS when the salary fluctuates."),
  allowances: z.array(z.object({ name: z.string().min(1).max(60), amount: z.number().min(0), taxable: z.boolean().optional().describe("Taxable by default.") })).max(8).optional().describe("Fixed monthly allowances. Given, the list replaces the one on record."),
  deductions: z.array(z.object({ name: z.string().min(1).max(60), amount: z.number().min(0) })).max(8).optional().describe("Fixed monthly deductions (a loan repayment…). Given, the list replaces the one on record."),
  bankName: z.string().max(60).optional(), bankAccountNumber: z.string().max(40).optional(),
  contractType: z.enum(["pkwtt", "pkwt", "freelance"]).optional().describe("pkwtt permanent (default), pkwt fixed term, freelance."),
};

function checkEmail(v: string | undefined): string | undefined {
  const email = clean(v, 254)?.toLowerCase();
  if (email && !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(email)) throw new BotError(`"${email}" is not an email address.`);
  return email;
}

/** The tax calendar has PPh 21, BPJS and payroll rows only for a company flagged as having employees: an entity setting people keep. */
const payrollFlagNote = (e: Entity) => (e.tax?.payroll ? undefined : `${e.name} is not flagged as having employees, so its tax calendar has no PPh 21, BPJS and payroll rows. A person switches it on under Settings, Entities.`);

const employeeOf = (x: Employee) => ({ id: x.id, name: x.name, position: x.position, basicSalary: x.basicSalary, allowances: x.allowances, deductions: x.deductions, ptkpStatus: x.ptkpStatus, taxMethod: x.taxMethod ?? "gross", contractType: x.contractType, joinDate: x.joinDate, endDate: x.endDate, active: x.active });

const PAYROLL_TOOLS = [
  tool({
    name: "add_employee", scopes: ["admin"], write: true,
    description: "Adds an employee to a company's payroll: the salary, allowances and tax status every month's run is computed from. Refused when the company already has an employee of that name or identity number: the answer gives the id of the one on record (change it with update_employee).",
    input: z.object({ company, name: z.string().min(1).max(120), basicSalary: z.number().min(0).describe("Monthly basic salary, IDR."), joinDate: day.describe("First day of work, YYYY-MM-DD."), endDate: day.optional().describe("Last day, for a contract that ends."), ...employeeShape }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const name = clean(i.name, 120)!;
      const twin = (await db.list("employees", { where: { entityId: e.id } })).find((x) => same(x.name, name) || (digits(i.nik).length >= 8 && digits(x.nik) === digits(i.nik)));
      if (twin) throw new BotError(`${e.name} already has an employee ${twin.name}. Its id is ${twin.id}.`, 409);
      if (i.endDate && i.endDate < i.joinDate) throw new BotError("The last day is before the first day of work.");
      const employee: Employee = {
        id: db.newId(), entityId: e.id, name, nik: clean(i.nik, 30), npwp: clean(i.npwp, 40), email: checkEmail(i.email), position: clean(i.position, 80), ptkpStatus: i.ptkpStatus ?? "TK/0", isForeign: i.isForeign ?? false,
        passportNumber: clean(i.passportNumber, 30), bpjsKesehatanNumber: clean(i.bpjsKesehatanNumber, 30), bpjsKetenagakerjaanNumber: clean(i.bpjsKetenagakerjaanNumber, 30),
        bpjs: { kesehatan: i.bpjs?.kesehatan ?? true, jht: i.bpjs?.jht ?? true, jp: i.bpjs?.jp ?? true, jkk: i.bpjs?.jkk ?? true, jkm: i.bpjs?.jkm ?? true, jkkRiskClass: (i.bpjs?.jkkRiskClass ?? 1) as 1 | 2 | 3 | 4 | 5 },
        taxMethod: i.taxMethod ?? "gross", bpjsAllowance: { kesehatan: i.bpjsPaidByCompany?.kesehatan ?? false, jht: i.bpjsPaidByCompany?.jht ?? false, jp: i.bpjsPaidByCompany?.jp ?? false }, bpjsWageBase: i.bpjsWageBase || undefined,
        basicSalary: roundMoney(i.basicSalary), allowances: (i.allowances ?? []).filter((a) => a.amount > 0).map((a) => ({ name: a.name.trim(), amount: roundMoney(a.amount), taxable: a.taxable ?? true })),
        deductions: (i.deductions ?? []).filter((d) => d.amount > 0).map((d) => ({ name: d.name.trim(), amount: roundMoney(d.amount) })),
        bankName: clean(i.bankName, 60), bankAccountNumber: clean(i.bankAccountNumber, 40), joinDate: i.joinDate, endDate: i.endDate, contractType: i.contractType ?? "pkwtt", active: true, createdAt: new Date().toISOString(),
      };
      await db.insert("employees", employee);
      return { created: true, company: e.name, employee: employeeOf(employee), note: payrollFlagNote(e) };
    },
  }),
  tool({
    name: "update_employee", scopes: ["admin"], write: true,
    description: "Changes an employee's record: salary, allowances, deductions, tax status, BPJS, bank details, the last day of work, or whether they are on the payroll. Only what is given changes. Runs already created keep their figures: recalculate a draft run with update_payroll_run.",
    input: z.object({ company, employee: z.string().min(1).max(120).describe("Employee name or id."), name: z.string().min(1).max(120).optional(), basicSalary: z.number().min(0).optional(), joinDate: day.optional(), endDate: day.nullable().optional().describe("Last day of work; null to clear it."), active: z.boolean().optional().describe("false takes the employee off the payroll."), ...employeeShape }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const cur = await oneEmployee(e, i.employee);
      const patch: Partial<Employee> = {};
      if (i.name !== undefined) patch.name = clean(i.name, 120);
      if (i.basicSalary !== undefined) patch.basicSalary = roundMoney(i.basicSalary);
      if (i.joinDate !== undefined) patch.joinDate = i.joinDate;
      if (i.endDate !== undefined) patch.endDate = i.endDate ?? undefined;
      if (i.active !== undefined) patch.active = i.active;
      for (const k of ["nik", "npwp", "position", "passportNumber", "bpjsKesehatanNumber", "bpjsKetenagakerjaanNumber", "bankName", "bankAccountNumber"] as const) if (i[k] !== undefined) patch[k] = clean(i[k], 80);
      if (i.email !== undefined) patch.email = checkEmail(i.email);
      if (i.ptkpStatus !== undefined) patch.ptkpStatus = i.ptkpStatus;
      if (i.isForeign !== undefined) patch.isForeign = i.isForeign;
      if (i.taxMethod !== undefined) patch.taxMethod = i.taxMethod;
      if (i.contractType !== undefined) patch.contractType = i.contractType;
      if (i.bpjsWageBase !== undefined) patch.bpjsWageBase = i.bpjsWageBase || undefined;
      if (i.bpjs) patch.bpjs = { ...cur.bpjs, ...Object.fromEntries(Object.entries(i.bpjs).filter(([, v]) => v !== undefined)) } as Employee["bpjs"];
      if (i.bpjsPaidByCompany) patch.bpjsAllowance = { kesehatan: false, jht: false, jp: false, ...cur.bpjsAllowance, ...Object.fromEntries(Object.entries(i.bpjsPaidByCompany).filter(([, v]) => v !== undefined)) };
      if (i.allowances) patch.allowances = i.allowances.filter((a) => a.amount > 0).map((a) => ({ name: a.name.trim(), amount: roundMoney(a.amount), taxable: a.taxable ?? true }));
      if (i.deductions) patch.deductions = i.deductions.filter((d) => d.amount > 0).map((d) => ({ name: d.name.trim(), amount: roundMoney(d.amount) }));
      if (Object.keys(patch).length === 0) throw new BotError("Say what to change: nothing was given besides the employee.");
      const next = { ...cur, ...patch };
      if (next.endDate && next.endDate < next.joinDate) throw new BotError("The last day is before the first day of work.");
      if (patch.name && (await db.list("employees", { where: { entityId: e.id } })).some((x) => x.id !== cur.id && same(x.name, patch.name))) throw new BotError(`${e.name} already has another employee named ${patch.name}.`, 409);
      const saved = (await db.update("employees", cur.id, patch))!;
      return { updated: true, company: e.name, changed: Object.keys(patch), employee: employeeOf(saved) };
    },
  }),
  tool({
    name: "preview_payroll", scopes: ["read"],
    description: "Computes a month's payroll for a company without saving anything: per employee the gross, PPh 21, BPJS and net pay, and the totals. The same computation create_payroll_run stores.",
    input: z.object({ company, month, adjustments }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const r = await previewRun(e.id, i.month, await overridesOf(e, i.adjustments));
      return { preview: true, ...runOf(e, { period: i.month, lines: r.lines, totals: r.totals }), existingRun: (await db.list("payroll_runs", { where: { entityId: e.id, period: i.month } }))[0]?.status };
    },
  }),
  tool({
    name: "create_payroll_run", scopes: ["admin"], write: true,
    description: "Creates the payroll run of a month for a company, as a draft: every active employee's payslip, computed from their record and this month's adjustments. One run per month: a second is refused. Nothing is in the ledger until approve_payroll_run.",
    input: z.object({ company, month, payDate: day.optional().describe("The day salaries are paid (the month's last day by default)."), adjustments }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const run = await createRun(e.id, i.month, i.payDate ?? lastDayOfMonth(i.month), await overridesOf(e, i.adjustments));
      return { created: true, ...runOf(e, run), note: payrollFlagNote(e) };
    },
  }),
  tool({
    name: "update_payroll_run", scopes: ["admin"], write: true,
    description: "Recalculates a draft payroll run from the employees' records as they are now, with new adjustments or a new pay date. Adjustments given replace those of the same employees; the others are kept. An approved run is not recalculated.",
    input: z.object({ company, month, payDate: day.optional(), adjustments }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const run = await oneRun(e, i.month);
      const kept = Object.fromEntries(run.lines.map((l) => [l.employeeId, { overtime: l.overtime || undefined, bonus: l.bonus || undefined, notes: l.notes } as LineOverride]));
      return { updated: true, ...runOf(e, await recalculateRun(run.id, await overridesOf(e, i.adjustments, kept), i.payDate)) };
    },
  }),
  tool({
    name: "approve_payroll_run", scopes: ["admin"], write: true,
    description: "Approves a draft payroll run: its journal entry is posted at the pay date (salaries, BPJS and PPh 21 expense and payables) and the amounts go to the month's PPh 21, BPJS and payroll rows of the tax calendar. This is not undone through the API: check preview or the draft first.",
    input: z.object({ company, month }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const run = await approveRun((await oneRun(e, i.month)).id, undefined, `${key.label} (API key)`);
      const journal = run.journalId ? await db.get("journal_entries", run.journalId) : null;
      return { approved: true, company: e.name, month: run.period, status: run.status, journalEntry: journal?.number, totals: run.totals, note: payrollFlagNote(e) };
    },
  }),
  tool({
    name: "mark_payroll_paid", scopes: ["admin"], write: true,
    description: "Marks an approved payroll run as paid. This is a status only: the money leaving the bank is recorded with record_expense against salaries payable, or by matching the statement line.",
    input: z.object({ company, month }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const run = await markRunPaid((await oneRun(e, i.month)).id);
      return { company: e.name, month: run.period, status: run.status, paidAt: run.paidAt };
    },
  }),
  tool({
    name: "delete_payroll_draft", scopes: ["admin"], write: true, destructive: true,
    description: "Deletes a draft payroll run (nothing of it is in the ledger). An approved or paid run is not deleted.",
    input: z.object({ company, month }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const run = await oneRun(e, i.month);
      await deleteDraftRun(run.id);
      return { deleted: true, company: e.name, month: run.period };
    },
  }),
];

// ---------- Tax calendar, withholding slips, VAT ----------

const filingOf = (o: TaxObligation, companyName: string, today: string) => ({ id: o.id, company: companyName, type: o.type, label: o.label, period: o.period, dataDue: o.dataDue, paymentDue: o.paymentDue, reportDue: o.reportDue, status: o.status, overdue: isOverdue(o, today), amount: o.amount, ntpn: o.ntpn, paidAt: o.paidAt, reportedAt: o.reportedAt, notes: o.notes });
const slipView = (s: WithholdingSlip) => ({ id: s.id, number: s.number, type: s.type, month: s.period, date: s.date, recipient: s.counterparty.name, objectCode: s.objectCode, object: s.objectLabel, gross: s.grossAmount, base: s.baseAmount, rate: s.rate, tax: s.taxAmount, facility: s.facility, status: s.status, ntpn: s.ntpn, coretaxNumber: s.coretaxNumber });
const SLIP_TYPES = ["pph21", "pph23", "pph26", "pph4_2", "pph15", "pph22"] as const;

async function oneSlip(e: Entity, ref: string): Promise<WithholdingSlip> {
  const wanted = lower(ref);
  const found = await db.list("withholding_slips", { where: (s) => s.entityId === e.id && (s.id === ref || lower(s.number) === wanted) });
  if (found.length !== 1) throw new BotError(`No withholding slip ${ref} in ${e.name} (see search_records with kind withholding_slips).`, 404);
  return found[0];
}

const TAX_TOOLS = [
  tool({
    name: "tax_calendar", scopes: ["read"],
    description: `The tax and compliance calendar: what each company has to file or pay, with its due dates and where it stands. Without \`month\` or \`year\`: everything due this month, and everything overdue. Types: ${OBLIGATION_TYPES.map((t) => `${t} (${OBLIGATION_LABELS[t]})`).join("; ")}. Statuses: ${OBLIGATION_STATUSES.join(", ")}; paid, reported and nil are closed.`,
    input: z.object({ company: company.optional().describe("Company name or id; every company when left out."), month: month.optional().describe("Filings due in this month, YYYY-MM."), year: z.number().int().min(2020).max(2100).optional().describe("Filings of this year's periods."), type: z.enum(OBLIGATION_TYPES).optional(), status: z.enum(OBLIGATION_STATUSES).optional(), openOnly: z.boolean().optional().describe("Leave out what is paid, reported or nil."), overdueOnly: z.boolean().optional(), limit }),
    run: async (_key, i) => {
      const entities = i.company ? [await oneEntity(i.company)] : await db.list("entities");
      const names = new Map(entities.map((e) => [e.id, e.name]));
      const today = todayISO(), thisMonth = periodOf(today);
      const closed = (o: TaxObligation) => o.status === "paid" || o.status === "reported" || o.status === "nil";
      const rows = (await db.list("tax_obligations", entities.length === 1 ? { where: { entityId: entities[0].id } } : {})).filter((o) => names.has(o.entityId)
        && (i.month ? o.reportDue.startsWith(i.month) : i.year ? o.period.startsWith(String(i.year)) : o.reportDue.startsWith(thisMonth) || isOverdue(o, today))
        && (!i.type || o.type === i.type) && (!i.status || o.status === i.status) && (!i.openOnly || !closed(o)) && (!i.overdueOnly || isOverdue(o, today)))
        .sort((a, b) => a.reportDue.localeCompare(b.reportDue) || (names.get(a.entityId) ?? "").localeCompare(names.get(b.entityId) ?? "") || a.type.localeCompare(b.type));
      const page = rows.slice(0, i.limit ?? 100);
      return { today, total: rows.length, returned: page.length, overdue: rows.filter((o) => isOverdue(o, today)).length, open: rows.filter((o) => !closed(o)).length, filings: page.map((o) => filingOf(o, names.get(o.entityId)!, today)) };
    },
  }),
  tool({
    name: "generate_tax_calendar", scopes: ["admin"], write: true,
    description: "Creates the rows of a year's tax calendar for a company, from its legal form and tax profile (monthly PPh, PPN when VAT-registered, BPJS and payroll, LKPM, annual returns). Rows that exist are left as they are, so it can be called again.",
    input: z.object({ company, year: z.number().int().min(2020).max(2100) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const added = await ensureObligations(e, i.year);
      return { company: e.name, year: i.year, added, total: (await db.list("tax_obligations", { where: (o) => o.entityId === e.id && o.period.startsWith(String(i.year)) })).length };
    },
  }),
  tool({
    name: "update_tax_filing", scopes: ["admin"], write: true,
    description: "Updates a row of the tax calendar: where the work stands, the amount, the payment reference (NTPN), the dates paid and reported, a note. Only what is given changes. Marking it paid or reported records that the team did so with the tax office: this tool files and pays nothing itself. Give the row's `id` (from tax_calendar), or `company`, `type` and `period`.",
    input: z.object({
      id: z.string().max(200).optional().describe("The row's id, from tax_calendar."), company: company.optional(), type: z.enum(OBLIGATION_TYPES).optional(), period: z.string().regex(/^\d{4}(-\d{2}|-Q[1-4])?$/).optional().describe("YYYY-MM, YYYY-Qn or YYYY, as the row shows it."),
      status: z.enum(OBLIGATION_STATUSES).optional(), amount: z.number().min(0).optional().describe("IDR."), ntpn: z.string().max(40).optional().describe("Payment reference of the tax office."), paidAt: day.optional(), reportedAt: day.optional(), notes: z.string().max(2000).optional(),
    }),
    run: async (_key, i) => {
      let row: TaxObligation | null = null;
      if (i.id) row = await db.get("tax_obligations", i.id);
      else {
        if (!i.company || !i.type || !i.period) throw new BotError("Give the row's `id`, or `company`, `type` and `period`.");
        const e = await oneEntity(i.company);
        row = await db.get("tax_obligations", `${e.id}:${i.type}:${i.period}`);
      }
      if (!row) throw new BotError("No such row in the tax calendar (see tax_calendar; generate_tax_calendar creates a year's rows).", 404);
      const patch: ObligationPatch = {};
      for (const k of ["status", "amount", "ntpn", "paidAt", "reportedAt", "notes"] as const) if (i[k] !== undefined) Object.assign(patch, { [k]: typeof i[k] === "string" ? (i[k] as string).trim() || undefined : i[k] });
      if (Object.keys(patch).length === 0) throw new BotError("Say what to change: a status, an amount, an NTPN, a date or a note.");
      const saved = await updateObligation(row.id, patch);
      const entity = await db.get("entities", saved.entityId);
      return { updated: true, changed: Object.keys(patch), filing: filingOf(saved, entity?.name ?? "", todayISO()) };
    },
  }),
  tool({
    name: "create_withholding_slip", scopes: ["admin"], write: true,
    description: "Creates a withholding slip (bukti potong) as a draft: the income tax the company withheld from a supplier, a landlord, a non-resident or an individual, computed from the object code's rate. Give `objectCode` (the tax office's income code, e.g. 24-104-05) or just `type` for its usual code. A recipient without an NPWP pays the higher rate where the rules say so. Refused when the same slip already exists.",
    input: z.object({
      company, type: z.enum(SLIP_TYPES).optional(), objectCode: z.string().min(3).max(20).optional(), date: day.optional().describe("Date withheld (today by default)."), month: month.optional().describe("Tax month it is reported in (the date's month by default)."),
      recipient: z.object({ name: z.string().min(1).max(200), npwp: z.string().max(40).optional(), nik: z.string().max(40).optional(), address: z.string().max(300).optional(), country: z.string().length(2).optional().describe("Two-letter code; ID by default.") }),
      amount: z.number().min(0).describe("The amount the tax is computed on (DPP), IDR; or the gross income when `amountIsGross` is true."), amountIsGross: z.boolean().optional().describe("The amount is the gross income: the base is derived with the object's deemed percentage."), dppPercent: z.number().min(1).max(100).optional(),
      treatyRate: z.number().min(0).max(1).optional().describe("PPh 26 with a valid DGT form: the treaty rate as a fraction (0.1 for 10%)."), rateOverride: z.number().min(0).max(1).optional().describe("A rate to apply instead, as a fraction (an exemption certificate, an object not in the list)."),
      facility: z.enum(["none", "skb", "dtp", "p3b"]).optional(), document: z.object({ type: z.enum(["invoice", "surat_tagihan", "faktur_pajak", "kontrak", "bukti_pembayaran", "lainnya"]), number: z.string().max(80).optional(), date: day.optional() }).optional().describe("The document the withholding is based on."),
      bill: z.string().max(100).optional().describe("The bill it belongs to: number or id."), description: z.string().max(500).optional(), ptkpStatus: z.enum(PTKP_STATUSES).optional().describe("PPh 21 only."), correction: z.boolean().optional(),
    }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      if (!i.type && !i.objectCode) throw new BotError("Give `objectCode`, or `type` for its usual code.");
      const objectCode = (i.objectCode ?? defaultObjectCode(i.type!)).trim();
      const obj = withholdingObject(objectCode);
      const type = obj?.type ?? i.type;
      if (!type) throw new BotError(`Object code ${objectCode} is not in the list: give \`type\` and \`rateOverride\` with it.`);
      if (!obj && i.rateOverride === undefined) throw new BotError(`Object code ${objectCode} is not in the list: give \`rateOverride\` for it.`);
      const date = i.date ?? todayISO(), period = i.month ?? periodOf(date);
      const bill = i.bill ? await oneBill(e, i.bill) : undefined;
      const facility = i.facility ?? (i.treatyRate !== undefined && type === "pph26" ? "p3b" : "none");
      const mine = await db.list("withholding_slips", { where: { entityId: e.id } });
      // The same slip twice: for the same bill, or else the same recipient, day and amount.
      const sameAmount = (x: WithholdingSlip) => Math.abs((x.grossAmount ?? x.baseAmount) - i.amount) < 1 || Math.abs(x.baseAmount - i.amount) < 1;
      const twin = mine.find((x) => x.objectCode === objectCode && x.period === period && (bill ? x.billId === bill.id : x.date === date && same(x.counterparty.name, i.recipient.name) && sameAmount(x)));
      if (twin) throw new BotError(`${e.name} already has this slip: ${twin.number} (${twin.status}). Its id is ${twin.id}.`, 409);
      const slip = await createSlip({
        entityId: e.id, type, objectCode, baseAmount: i.amount, grossAmount: i.amountIsGross ? i.amount : undefined, dppPercent: i.dppPercent, hasNpwp: digits(i.recipient.npwp).length >= 15,
        treatyRate: facility === "p3b" && type === "pph26" ? i.treatyRate : undefined, rateOverride: i.rateOverride, period, date,
        counterparty: { name: clean(i.recipient.name, 200)!, npwp: clean(i.recipient.npwp, 40), nik: clean(i.recipient.nik, 40), address: clean(i.recipient.address, 300), country: (i.recipient.country ?? "ID").toUpperCase() },
        description: clean(i.description, 500), billId: bill?.id, facility, correction: i.correction, ptkpStatus: i.ptkpStatus, document: i.document,
      });
      return { created: true, company: e.name, slip: slipView(slip) };
    },
  }),
  tool({
    name: "set_withholding_slip_status", scopes: ["admin"], write: true,
    description: "Moves a withholding slip between draft, issued (given to the recipient) and reported (filed with the monthly return), and records the payment reference (NTPN) or the number the tax office's system gave it. This records what the team did: it files nothing itself.",
    input: z.object({ company, slip: z.string().min(1).max(100).describe("Slip number (BP-2026-0004) or id."), status: z.enum(["draft", "issued", "reported"]), ntpn: z.string().max(40).optional(), coretaxNumber: z.string().max(40).optional() }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const slip = await oneSlip(e, i.slip);
      const saved = (await db.update("withholding_slips", slip.id, { status: i.status, ...(clean(i.ntpn, 40) ? { ntpn: clean(i.ntpn, 40) } : {}), ...(clean(i.coretaxNumber, 40) ? { coretaxNumber: clean(i.coretaxNumber, 40) } : {}) }))!;
      return { company: e.name, slip: slipView(saved) };
    },
  }),
  tool({
    name: "delete_withholding_slip", scopes: ["admin"], write: true, destructive: true,
    description: "Deletes a draft withholding slip. One that was issued or reported is not deleted.",
    input: z.object({ company, slip: z.string().min(1).max(100) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const slip = await oneSlip(e, i.slip);
      if (slip.status !== "draft") throw new BotError(`${slip.number} is ${slip.status}: only a draft slip is deleted.`, 409);
      await db.remove("withholding_slips", slip.id);
      return { deleted: true, company: e.name, slip: slip.number };
    },
  }),
  tool({
    name: "vat_return", scopes: ["read"],
    description: "The VAT (PPN) register of a company for a month: output VAT from invoices, input VAT from bills (creditable with an e-Faktur number), the rows added by hand, and what is payable or overpaid.",
    input: z.object({ company, month, carriedForward: z.number().min(0).optional().describe("Overpayment carried from the month before, IDR.") }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const r = await ppnRegisterForEntity(e.id, i.month, i.carriedForward ?? 0);
      return { company: e.name, vatRegistered: Boolean(e.tax?.pkp), currency: "IDR", ...r.summary, rows: r.rows.slice(0, 200).map((x) => ({ direction: x.direction, date: x.date, counterparty: x.counterparty, npwp: x.npwp, faktur: x.fakturNumber, document: x.docNumber, dpp: x.dpp, ppn: x.ppn, creditable: x.creditable, source: x.source, id: x.source === "manual" ? x.sourceId : undefined })), rowsTotal: r.rows.length };
    },
  }),
  tool({
    name: "add_vat_entry", scopes: ["admin"], write: true,
    description: "Adds a row to a company's VAT register by hand, for VAT that is not on an invoice or a bill of the books (an import document, a faktur received outside a bill). Input VAT counts as creditable only with a faktur number. Refused when the same row exists.",
    input: z.object({ company, direction: z.enum(["output", "input"]), date: day, counterparty: z.string().min(1).max(200), npwp: z.string().max(40).optional(), fakturNumber: z.string().max(40).optional(), dpp: z.number().min(0).describe("Tax base, IDR."), ppn: z.number().min(0).describe("VAT, IDR."), creditable: z.boolean().optional().describe("Input VAT only (true by default, when a faktur number is given)."), notes: z.string().max(500).optional() }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const faktur = clean(i.fakturNumber, 40);
      const twin = (await db.list("vat_transactions", { where: { entityId: e.id, period: i.date.slice(0, 7) } })).find((v) => v.direction === i.direction && (faktur ? v.fakturNumber === faktur : v.date === i.date && same(v.counterparty.name, i.counterparty) && Math.abs(v.ppn - i.ppn) < 1));
      if (twin) throw new BotError(`This row is already in the register of ${i.date.slice(0, 7)}. Its id is ${twin.id}.`, 409);
      const row: VatTransaction = { id: db.newId(), entityId: e.id, direction: i.direction, date: i.date, period: i.date.slice(0, 7), counterparty: { name: clean(i.counterparty, 200)!, npwp: clean(i.npwp, 40) }, fakturNumber: faktur, dpp: i.dpp, ppn: i.ppn, rate: i.dpp > 0 ? i.ppn / i.dpp : 0, creditable: i.direction === "output" ? true : (i.creditable ?? true) && Boolean(faktur), notes: clean(i.notes, 500), createdAt: new Date().toISOString() };
      await db.insert("vat_transactions", row);
      return { added: true, company: e.name, entry: { id: row.id, month: row.period, direction: row.direction, counterparty: row.counterparty.name, dpp: row.dpp, ppn: row.ppn, creditable: row.creditable } };
    },
  }),
  tool({
    name: "delete_vat_entry", scopes: ["admin"], write: true, destructive: true,
    description: "Removes a row that was added to the VAT register by hand (its id comes from vat_return or add_vat_entry). VAT that comes from an invoice or a bill is corrected on that document.",
    input: z.object({ company, id: z.string().min(1).max(120) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const row = await db.get("vat_transactions", i.id);
      if (!row || row.entityId !== e.id) throw new BotError(`No hand-added VAT row ${i.id} in ${e.name} (see vat_return).`, 404);
      await db.remove("vat_transactions", row.id);
      return { deleted: true, company: e.name, month: row.period };
    },
  }),
];

// ---------- Fixed assets ----------

const GROUPS = ["group1", "group2", "group3", "group4", "building_permanent", "building_non_permanent", "land"] as const;
const GROUP_HELP = "Fiscal group: group1 (4 years: computers, small tools), group2 (8 years: vehicles, furniture, machines), group3 (16 years), group4 (20 years), building_permanent (20 years), building_non_permanent (10 years), land (not depreciated).";

const oneAsset = async (e: Entity, ref: string) => oneOf(await db.list("fixed_assets", { where: { entityId: e.id } }), ref, (a) => a.name, "asset", `the register of ${e.name} (see asset_register)`);

function assetOf(a: FixedAsset, accounts: Array<{ id: string; code: string; name: string }>) {
  const acc = (id: string) => { const x = accounts.find((y) => y.id === id); return x ? `${x.code} ${x.name}` : undefined; };
  return {
    id: a.id, name: a.name, status: a.status, waitsForReview: a.needsReview || undefined, account: acc(a.assetAccountId), accumulatedDepreciationAccount: acc(a.accumDeprAccountId), depreciationExpenseAccount: acc(a.deprExpenseAccountId),
    acquisitionDate: a.acquisitionDate, cost: a.cost, salvageValue: a.salvageValue, accumulatedDepreciation: a.accumulatedDepreciation, netBookValue: netBookValue(a), fiscalGroup: a.fiscalGroup, method: a.method, usefulLifeMonths: a.usefulLifeMonths,
    depreciatedThrough: a.depreciatedThrough, disposedAt: a.disposedAt, disposalProceeds: a.disposalProceeds, disposalGainOrLoss: a.disposalGainLoss, notes: a.notes,
  };
}

const ASSET_TOOLS = [
  tool({
    name: "asset_register", scopes: ["read"],
    description: "The fixed asset register of a company: each asset with its cost, accumulated depreciation, net book value, fiscal group, the month it is depreciated through, and whether it still waits for review. An asset bought through a bill, an expense or a journal entry on a fixed-asset account is registered automatically and waits for review (update_asset with `confirm`).",
    input: z.object({ company, status: z.enum(["active", "fully_depreciated", "disposed"]).optional(), waitingForReview: z.boolean().optional(), search: z.string().max(120).optional() }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const [assets, accounts] = await Promise.all([db.list("fixed_assets", { where: { entityId: e.id } }), entityAccounts(e.id)]);
      const rows = assets.filter((a) => (!i.status || a.status === i.status) && (i.waitingForReview === undefined || Boolean(a.needsReview) === i.waitingForReview) && (!i.search || lower(a.name).includes(lower(i.search)))).sort((a, b) => a.acquisitionDate.localeCompare(b.acquisitionDate) || a.name.localeCompare(b.name));
      const inUse = rows.filter((a) => a.status !== "disposed");
      return { company: e.name, currency: "IDR", automaticMonthlyDepreciation: autoDepreciationOn(e), total: rows.length, waitingForReview: rows.filter((a) => a.needsReview).length, cost: roundMoney(inUse.reduce((t, a) => t + a.cost, 0)), accumulatedDepreciation: roundMoney(inUse.reduce((t, a) => t + a.accumulatedDepreciation, 0)), netBookValue: roundMoney(inUse.reduce((t, a) => t + netBookValue(a), 0)), assets: rows.slice(0, 200).map((a) => assetOf(a, accounts)) };
    },
  }),
  tool({
    name: "register_asset", scopes: ["admin"], write: true,
    description: `Adds an asset to a company's register by hand, for an asset whose purchase is already in the ledger. It posts nothing: the purchase itself is recorded with create_bill, record_expense or post_journal_entry, and an asset bought that way is registered automatically. Depreciation starts with the next run. ${GROUP_HELP} Refused when the register already has the same asset.`,
    input: z.object({
      company, name: z.string().min(1).max(160), cost: z.number().positive().describe("IDR."), acquisitionDate: day, fiscalGroup: z.enum(GROUPS), account: z.string().min(1).max(120).describe("The fixed-asset (cost) account: code (1-2300) or id."),
      accumulatedDepreciationAccount: z.string().max(120).optional().describe("Left out: the account paired with the cost account."), depreciationExpenseAccount: z.string().max(120).optional().describe("Left out: the company's depreciation expense account."),
      method: z.enum(["straight_line", "declining_balance"]).optional().describe("straight_line by default."), usefulLifeMonths: z.number().int().min(1).max(600).optional().describe("Left out: the fiscal group's life."), salvageValue: z.number().min(0).optional(), bill: z.string().max(100).optional().describe("The bill it was bought with: number or id."),
    }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const accounts = await entityAccounts(e.id);
      const cost = oneAccount(e, accounts, i.account);
      if (cost.subtype !== "fixed_asset" && cost.subtype !== "other_asset") throw new BotError(`${cost.code} ${cost.name} is not a fixed-asset account.`, 409);
      const accum = i.accumulatedDepreciationAccount ? oneAccount(e, accounts, i.accumulatedDepreciationAccount) : pairedAccumAccount(cost, accounts);
      const expense = i.depreciationExpenseAccount ? oneAccount(e, accounts, i.depreciationExpenseAccount) : defaultDeprExpenseAccount(cost, accounts);
      if (!accum || !expense) throw new BotError(`The chart of ${e.name} has no ${accum ? "depreciation expense" : "accumulated depreciation"} account to use: give it.`, 409);
      const name = clean(i.name, 160)!;
      const twin = (await db.list("fixed_assets", { where: { entityId: e.id } })).find((a) => same(a.name, name) && a.acquisitionDate === i.acquisitionDate && Math.abs(a.cost - i.cost) < 1);
      if (twin) throw new BotError(`The register of ${e.name} already has ${twin.name}, bought ${twin.acquisitionDate}. Its id is ${twin.id}.`, 409);
      const bill = i.bill ? await oneBill(e, i.bill) : undefined;
      const asset = await createAsset(e.id, { name, assetAccountId: cost.id, accumDeprAccountId: accum.id, deprExpenseAccountId: expense.id, acquisitionDate: i.acquisitionDate, cost: i.cost, salvageValue: i.salvageValue, fiscalGroup: i.fiscalGroup, method: i.method, usefulLifeMonths: i.usefulLifeMonths, billId: bill?.id });
      return { registered: true, company: e.name, asset: assetOf(asset, accounts) };
    },
  }),
  tool({
    name: "update_asset", scopes: ["admin"], write: true,
    description: `Corrects an asset of the register, or with \`confirm\` true confirms one that waits for review so its depreciation can start. Name, fiscal group, method, useful life and salvage value can change only while no depreciation is posted on it; the accounts and the notes until it is disposed of. ${GROUP_HELP} For an asset brought in from earlier books and still waiting for review, its cost, acquisition date and what was depreciated before can be set too.`,
    input: z.object({
      company, asset: z.string().min(1).max(160).describe("Asset name or id."), confirm: z.boolean().optional(), name: z.string().min(1).max(160).optional(), fiscalGroup: z.enum(GROUPS).optional(), method: z.enum(["straight_line", "declining_balance"]).optional(), usefulLifeMonths: z.number().int().min(1).max(600).optional(), salvageValue: z.number().min(0).optional(),
      account: z.string().max(120).optional(), accumulatedDepreciationAccount: z.string().max(120).optional(), depreciationExpenseAccount: z.string().max(120).optional(), notes: z.string().max(2000).optional(),
      acquisitionDate: day.optional(), cost: z.number().positive().optional(), depreciatedBefore: z.number().min(0).optional().describe("Accumulated depreciation the earlier books carried, IDR."), depreciatedBeforeThrough: month.nullable().optional().describe("Last month the earlier books depreciated, YYYY-MM; null when it was never depreciated."),
    }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const asset = await oneAsset(e, i.asset);
      const accounts = await entityAccounts(e.id);
      const id = (ref: string | undefined) => (ref ? oneAccount(e, accounts, ref).id : undefined);
      const saved = await updateAsset(e.id, asset.id, {
        confirm: i.confirm, name: i.name, fiscalGroup: i.fiscalGroup, method: i.method, usefulLifeMonths: i.usefulLifeMonths, salvageValue: i.salvageValue, assetAccountId: id(i.account), accumDeprAccountId: id(i.accumulatedDepreciationAccount), deprExpenseAccountId: id(i.depreciationExpenseAccount),
        notes: i.notes, acquisitionDate: i.acquisitionDate, cost: i.cost, takeOnAccumulated: i.depreciatedBefore, takeOnThrough: i.depreciatedBeforeThrough,
      });
      return { updated: true, confirmed: i.confirm ? !saved.needsReview : undefined, company: e.name, asset: assetOf(saved, accounts) };
    },
  }),
  tool({
    name: "remove_asset", scopes: ["admin"], write: true, destructive: true,
    description: "Takes an asset out of the register when it was not an asset after all, or a duplicate. The ledger is unchanged. Refused once depreciation or a disposal is posted on it: such an asset is sold or scrapped with dispose_asset.",
    input: z.object({ company, asset: z.string().min(1).max(160) }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const asset = await oneAsset(e, i.asset);
      await deleteAsset(e.id, asset.id);
      return { removed: true, company: e.name, asset: asset.name };
    },
  }),
  tool({
    name: "run_depreciation", scopes: ["admin"], write: true,
    description: "Posts depreciation for every active asset of a company up to and including a month: one journal entry dated the month's last day. Months skipped before are caught up; assets already depreciated through that month, and assets waiting for review, are left out, so calling it again posts nothing twice.",
    input: z.object({ company, month }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const r = await runDepreciation(e.id, i.month);
      const waiting = (await db.list("fixed_assets", { where: { entityId: e.id, status: "active" } })).filter((a) => a.needsReview).map((a) => a.name);
      return { company: e.name, through: i.month, posted: Boolean(r.journal), journalEntry: r.journal?.number, total: roundMoney(r.runs.reduce((t, x) => t + x.amount, 0)), assets: r.runs.map((x) => ({ asset: x.asset.name, amount: x.amount, months: x.periods })), notDepreciatedBecauseWaitingForReview: waiting.length ? waiting : undefined, note: r.journal ? undefined : `Nothing to post: every asset is already depreciated through ${i.month}.` };
    },
  }),
  tool({
    name: "dispose_asset", scopes: ["admin"], write: true,
    description: "Sells, scraps or writes off an asset: depreciation that is behind is posted up to the month before, then the disposal entry takes the asset out and books the gain or the loss. For a sale give `proceeds` (IDR) and where they went: `bankAccount`, `line` (the statement line that is the sale, which is matched), or `onCredit` true when not yet received. Without proceeds the asset is scrapped. An asset waiting for review is confirmed first.",
    input: z.object({ company, asset: z.string().min(1).max(160), date: day.describe("Disposal date."), proceeds: z.number().min(0).optional(), bankAccount: z.string().max(200).optional(), line: z.string().max(120).optional().describe("Id of the statement line (money in) that is the sale."), onCredit: z.boolean().optional() }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const asset = await oneAsset(e, i.asset);
      const proceeds = i.proceeds ?? 0;
      if (proceeds > 0 && !i.bankAccount && !i.line && !i.onCredit) throw new BotError("Say where the proceeds went: `bankAccount`, `line`, or `onCredit` true when they are not received yet.");
      if (proceeds === 0 && (i.bankAccount || i.line)) throw new BotError("Give the `proceeds` received, or leave the bank account and the line out for an asset that was scrapped.");
      const bank = proceeds > 0 && i.bankAccount && !i.line ? await oneBank(key, e, i.bankAccount) : undefined;
      const journal = await disposeAsset(e.id, asset.id, { date: i.date, proceeds, bankAccountId: bank?.id, bankTransactionId: proceeds > 0 ? i.line || undefined : undefined });
      const after = (await db.get("fixed_assets", asset.id))!;
      const result = after.disposalGainLoss ?? 0;
      return { disposed: true, company: e.name, asset: asset.name, date: i.date, journalEntry: journal.number, proceeds, netBookValueAtDisposal: roundMoney(proceeds - result), gain: result > 0 ? result : undefined, loss: result < 0 ? -result : undefined, statementLineMatched: Boolean(proceeds > 0 && i.line) || undefined };
    },
  }),
];

// ---------- Transfers between bank accounts ----------

const TRANSFER_TOOLS = [
  tool({
    name: "record_transfer", scopes: ["admin"], write: true,
    description: "Records money moved between two bank or cash accounts of the same company: one entry, out of one and into the other, with the bank's fee when there is one. `amount` is what was sent, in the source account's currency unless `currency` says otherwise. Between two currencies give what arrived: `toAmount` in the destination's currency, or `toAmountIDR`. Give `fromLine` and `toLine` (ids of the two statement lines) to match them at the same time. This records a transfer that happened: it moves no money.",
    input: z.object({
      company, from: z.string().min(1).max(200).describe("Source bank account: name or id."), to: z.string().min(1).max(200).describe("Destination bank account: name or id."), date: day.optional().describe("Today by default."), amount: z.number().positive(),
      currency: z.string().length(3).optional().describe("Currency of `amount` (the source account's by default)."), fxRate: z.number().positive().optional().describe("IDR per 1 unit of a foreign `currency`. Left out: Bank Indonesia's rate of the date."),
      toAmount: z.number().positive().optional().describe("What arrived, in the destination account's currency."), toAmountIDR: z.number().positive().optional().describe("What arrived, valued in IDR."), feeIDR: z.number().min(0).optional().describe("Bank fee, IDR."), reference: z.string().max(120).optional(),
      fromLine: z.string().max(120).optional().describe("Statement line of the source account (money out)."), toLine: z.string().max(120).optional().describe("Statement line of the destination account (money in)."),
    }),
    run: async (key, i) => {
      const e = await oneEntity(i.company);
      const [from, to] = [await oneBank(key, e, i.from), await oneBank(key, e, i.to)];
      const date = i.date ?? todayISO(), currency = (i.currency ?? from.currency).toUpperCase();
      const lineOf = async (id: string | undefined, bankId: string, out: boolean): Promise<BankTransaction | undefined> => {
        if (!id) return undefined;
        const tx = await db.get("bank_transactions", id);
        if (!tx || tx.entityId !== e.id) throw new BotError(`No statement line ${id} in ${e.name}.`, 404);
        if (tx.bankAccountId !== bankId) throw new BotError(`Statement line ${id} is not a line of ${out ? from.name : to.name}.`, 409);
        if (tx.status !== "unmatched") throw new BotError(`Statement line ${id} is already ${tx.status}.`, 409);
        if (out ? tx.amount >= 0 : tx.amount <= 0) throw new BotError(`Statement line ${id} is money ${tx.amount >= 0 ? "in" : "out"}: the ${out ? "source" : "destination"} side of a transfer is money ${out ? "out" : "in"}.`, 409);
        return tx;
      };
      const [outLine, inLine] = [await lineOf(i.fromLine, from.id, true), await lineOf(i.toLine, to.id, false)];
      const r = await transfer(e.id, { fromBankAccountId: from.id, toBankAccountId: to.id, date, amount: i.amount, currency, fxRate: currency === "IDR" ? undefined : await rateOn(currency, date, i.fxRate), toAmount: i.toAmount, toAmountIDR: i.toAmountIDR, feeIDR: i.feeIDR || undefined, reference: clean(i.reference, 120), bankTransactionId: (outLine ?? inLine)?.id });
      // The second statement line is the same entry seen from the other account.
      if (outLine && inLine) await linkBankTransaction(e.id, inLine.id, r.journal.id);
      return { recorded: true, company: e.name, payment: r.payment.id, from: from.name, to: to.name, date, amount: r.payment.amount, currency: r.payment.currency, fxRate: currency === "IDR" ? undefined : r.payment.fxRate, feeIDR: i.feeIDR || undefined, journalEntry: r.journal.number, statementLinesMatched: [outLine, inLine].filter(Boolean).length };
    },
  }),
];

export const OFFICE_TOOLS = [...PAYROLL_TOOLS, ...TAX_TOOLS, ...ASSET_TOOLS, ...TRANSFER_TOOLS] as unknown as BotTool<never>[];
