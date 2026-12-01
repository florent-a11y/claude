/**
 * Creating a client outside the company form: used by a program holding an API key (lib/bot-tools.ts). The same
 * records the form makes: the company in the directory, its contact, the "Company created" line on its timeline
 * and, when asked, its set of books (entity, standard chart of accounts, default tax profile).
 *
 * A program retries, and an assistant may be told about the same client twice, so two guards the form does not
 * need: a company with the same name is refused with the id of the one that exists, and a contact with the same
 * email is linked rather than created again.
 */
import { db } from "./db";
import { ensureBooksForCompany } from "../app/settings/entities/create-entity";
import { CompanyDeleteError, companyDeletePlan, deleteCompany } from "./company-delete";
import { normName } from "./importers";
import { ENTITY_TYPES, type Activity, type Company, type Contact, type Entity } from "./types";

export class ClientError extends Error {
  constructor(message: string, public existingId?: string) { super(message); }
}

export interface NewClientInput {
  name: string;
  /** Legal form; left out, the company is recorded as a prospect. */
  legalForm?: (typeof ENTITY_TYPES)[number];
  status?: Company["status"];
  country?: string; region?: string; npwp?: string; nib?: string; address?: string; notes?: string; tags?: string[];
  contact?: { firstName: string; lastName?: string; email?: string; phone?: string };
  /** ILA keeps the books: create them with the client. */
  keepBooks?: boolean;
  /** The customer's id in QuickBooks, when the client comes from there: the same id is never brought in twice. */
  qboCustomerId?: string;
}
export interface NewClient { company: Company; contact?: Contact; contactCreated: boolean; books?: Entity; booksCreated: boolean }

/** Names are compared as the imports compare them: "PT. Example Bali" is "pt example bali". */
const same = (a: string, b: string) => normName(a) === normName(b);
const text = (v: string | undefined, max: number) => (v ?? "").replace(/\r\n?/g, "\n").trim().slice(0, max) || undefined;

export async function createClient(input: NewClientInput, by: { name: string; userId?: string; /** The caller is a program holding an API key: a contact it enters is marked as such. */ apiKey?: boolean }): Promise<NewClient> {
  const name = (input.name ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  if (!name) throw new ClientError("The client needs a name.");
  if (input.legalForm && !ENTITY_TYPES.includes(input.legalForm)) throw new ClientError(`Unknown legal form "${input.legalForm}". Use one of: ${ENTITY_TYPES.join(", ")}.`);
  const country = (input.country ?? "ID").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ClientError("The country is a two-letter code (ID, HK, FR…).");
  const qbo = text(input.qboCustomerId, 60);
  const existing = (await db.list("companies", { where: (c) => same(c.name, name) || Boolean(qbo && c.qboCustomerId === qbo) }))[0];
  if (existing) throw new ClientError(existing.qboCustomerId && existing.qboCustomerId === qbo && !same(existing.name, name) ? `QuickBooks customer ${qbo} is already here as "${existing.name}".` : `A client named "${existing.name}" already exists.`, existing.id);
  if (input.keepBooks && !input.legalForm) throw new ClientError("Books need the legal form of the company (pt_pma, pt_pmdn, cv…).");
  const now = new Date().toISOString();

  // The contact first, so the company is saved with it as its primary contact.
  let contact: Contact | undefined, contactCreated = false;
  if (input.contact) {
    const firstName = text(input.contact.firstName, 80);
    if (!firstName) throw new ClientError("The contact needs a first name.");
    const email = text(input.contact.email, 254)?.toLowerCase();
    if (email && !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(email)) throw new ClientError(`"${email}" is not an email address.`);
    contact = email ? (await db.list("contacts", { where: (c) => (c.email ?? "").toLowerCase() === email }))[0] : undefined;
    if (!contact) {
      contact = await db.insert("contacts", { id: db.newId(), firstName, lastName: text(input.contact.lastName, 80) ?? "", email, phone: text(input.contact.phone, 40), companyIds: [], tags: [], createdAt: now, addedByApiKey: by.apiKey ? by.name : undefined });
      contactCreated = true;
    }
  }
  const company: Company = {
    id: db.newId(), name, type: input.legalForm ?? "prospect", country, region: text(input.region, 60), npwp: text(input.npwp, 40), nib: text(input.nib, 40), address: text(input.address, 400),
    primaryContactId: contact?.id, status: input.status ?? (input.legalForm ? "active" : "lead"), subscriptions: [], tags: (input.tags ?? []).map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 12),
    notes: text(input.notes, 5000), qboCustomerId: qbo, createdAt: now,
  };
  await db.insert("companies", company);
  if (contact && !contact.companyIds.includes(company.id)) contact = (await db.update("contacts", contact.id, { companyIds: [...contact.companyIds, company.id], updatedAt: now }))!;
  await db.insert("activities", { id: db.newId(), kind: "system", subject: "Company created", at: now, byUserId: by.userId, byName: by.name, companyId: company.id, contactId: contact?.id });
  let books: Entity | undefined, booksCreated = false;
  if (input.keepBooks) {
    const made = await ensureBooksForCompany(company);
    books = made.entity; booksCreated = made.created;
    await db.insert("activities", { id: db.newId(), kind: "system", subject: made.created ? "Books created" : "Books linked", body: made.created ? `Entity ${made.entity.name} with the standard chart of accounts and the default tax profile` : `Existing entity ${made.entity.name}`, at: new Date().toISOString(), byUserId: by.userId, byName: by.name, companyId: company.id, entityId: made.entity.id });
  }
  return { company: (await db.get("companies", company.id)) ?? company, contact, contactCreated, books, booksCreated };
}

// ---------- Many clients at once ----------

export interface BulkClients {
  created: Array<{ index: number; id: string; name: string; contactId?: string }>;
  /** Already in the directory (the same name, or the same QuickBooks customer): nothing was created for them. */
  skipped: Array<{ index: number; name: string; reason: string; existingId: string }>;
  failed: Array<{ index: number; name: string; message: string }>;
}

const EMAIL = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/**
 * Creates many clients in one pass: for bringing a customer list over from another system. The directory is read
 * once and the new records are written together, so a few hundred clients take seconds, not minutes. Each client
 * stands alone: one already in the directory is skipped and reported with the id of the one that exists (and takes
 * the QuickBooks id it lacked, so later imports find it), one that cannot be created is reported with the reason,
 * and the rest are created. Sending the same list again creates nothing twice. Books are not created here.
 */
export async function createClients(inputs: NewClientInput[], by: { name: string; userId?: string; apiKey?: boolean }): Promise<BulkClients> {
  const [companies, contacts] = await Promise.all([db.list("companies"), db.list("contacts")]);
  const byName = new Map(companies.map((c) => [normName(c.name), c] as const));
  const byQbo = new Map(companies.flatMap((c) => (c.qboCustomerId ? [[c.qboCustomerId, c] as const] : [])));
  const byEmail = new Map(contacts.flatMap((c) => (c.email ? [[c.email.toLowerCase(), c] as const] : [])));
  const now = new Date().toISOString();
  const out: BulkClients = { created: [], skipped: [], failed: [] };
  const newCompanies: Company[] = [], newContacts: Contact[] = [], newActivities: Activity[] = [];
  /** Contacts that were already there and gain a company; companies that were already there and gain their QuickBooks id. */
  const contactLinks = new Map<string, string[]>(), qboPatches = new Map<string, string>();
  const fresh = new Set<string>();

  for (const [index, input] of inputs.entries()) {
    const name = (input.name ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    const fail = (message: string) => { out.failed.push({ index, name, message }); };
    if (!normName(name)) { fail("The client needs a name."); continue; }
    if (input.legalForm && !ENTITY_TYPES.includes(input.legalForm)) { fail(`Unknown legal form "${input.legalForm}". Use one of: ${ENTITY_TYPES.join(", ")}.`); continue; }
    if (input.keepBooks) { fail("Books are created one client at a time: create this client on its own with keepBooks."); continue; }
    const country = (input.country ?? "ID").trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(country)) { fail("The country is a two-letter code (ID, HK, FR…)."); continue; }
    const qbo = text(input.qboCustomerId, 60);
    const existing = (qbo && byQbo.get(qbo)) || byName.get(normName(name));
    if (existing) {
      const inBatch = fresh.has(existing.id);
      out.skipped.push({ index, name, existingId: existing.id, reason: inBatch ? `Repeated in this list (same ${qbo && existing.qboCustomerId === qbo ? "QuickBooks customer" : "name"} as "${existing.name}").` : qbo && existing.qboCustomerId === qbo ? `QuickBooks customer ${qbo} is already here as "${existing.name}".` : `A client named "${existing.name}" already exists.` });
      if (qbo && !existing.qboCustomerId && !byQbo.has(qbo)) { existing.qboCustomerId = qbo; byQbo.set(qbo, existing); if (!inBatch) qboPatches.set(existing.id, qbo); }
      continue;
    }
    let contact: Contact | undefined;
    if (input.contact) {
      const firstName = text(input.contact.firstName, 80);
      const email = text(input.contact.email, 254)?.toLowerCase();
      if (!firstName) { fail("The contact needs a first name."); continue; }
      if (email && !EMAIL.test(email)) { fail(`"${email}" is not an email address.`); continue; }
      contact = email ? byEmail.get(email) : undefined;
      if (!contact) {
        contact = { id: db.newId(), firstName, lastName: text(input.contact.lastName, 80) ?? "", email, phone: text(input.contact.phone, 40), companyIds: [], tags: [], createdAt: now, addedByApiKey: by.apiKey ? by.name : undefined };
        newContacts.push(contact);
        if (email) byEmail.set(email, contact);
      }
    }
    const company: Company = {
      id: db.newId(), name, type: input.legalForm ?? "prospect", country, region: text(input.region, 60), npwp: text(input.npwp, 40), nib: text(input.nib, 40), address: text(input.address, 400),
      primaryContactId: contact?.id, status: input.status ?? (input.legalForm ? "active" : "lead"), subscriptions: [], tags: (input.tags ?? []).map((t) => t.trim().slice(0, 40)).filter(Boolean).slice(0, 12),
      notes: text(input.notes, 5000), qboCustomerId: qbo, createdAt: now,
    };
    if (contact) {
      if (newContacts.includes(contact)) contact.companyIds.push(company.id);
      else contactLinks.set(contact.id, [...(contactLinks.get(contact.id) ?? contact.companyIds), company.id]);
    }
    newCompanies.push(company); fresh.add(company.id);
    byName.set(normName(name), company);
    if (qbo) byQbo.set(qbo, company);
    newActivities.push({ id: db.newId(), kind: "system", subject: "Company created", at: now, byUserId: by.userId, byName: by.name, companyId: company.id, contactId: contact?.id });
    out.created.push({ index, id: company.id, name: company.name, contactId: contact?.id });
  }
  // Contacts first, so no company is ever stored pointing at a contact that is not there.
  await db.insertMany("contacts", newContacts);
  await db.insertMany("companies", newCompanies);
  await db.insertMany("activities", newActivities);
  for (const [id, companyIds] of contactLinks) await db.update("contacts", id, { companyIds: [...new Set(companyIds)], updatedAt: now });
  for (const [id, qboCustomerId] of qboPatches) await db.update("companies", id, { qboCustomerId, updatedAt: now });
  return out;
}

// ---------- Duplicates ----------

/** Words that say what kind of company it is, not which one: "PT Example Bali" and "Example Bali, PT" are the same name. */
const LEGAL_WORDS = new Set(["pt", "cv", "ltd", "limited", "llc", "inc", "tbk", "pte", "pma", "pmdn", "co", "corp", "corporation", "company", "gmbh", "pty", "sarl", "sas", "bv", "ud", "yayasan", "perorangan"]);
const coreName = (name: string) => normName(name).split(" ").filter((w) => w && !LEGAL_WORDS.has(w)).sort().join(" ");
const digitsOf = (v: string | undefined) => (v ?? "").replace(/\D/g, "");

export interface DuplicateGroup {
  /** Why they look like the same client. */
  reason: "same name" | "same tax number" | "same QuickBooks customer";
  clients: Array<{ id: string; name: string; legalForm: Company["type"]; status: Company["status"]; npwp?: string; fromQuickBooks: boolean; createdAt: string; contacts: number; invoices: number; bills: number; keepsBooks: boolean }>;
}

/**
 * Clients that look like the same one entered twice: the same name once the legal form and the punctuation are set
 * aside, the same tax number, or the same QuickBooks customer. Each comes with what hangs on it, so the one to keep
 * is the one with history. A suggestion to look at, not a verdict: two real companies can share a name.
 */
export async function duplicateClients(): Promise<DuplicateGroup[]> {
  const [companies, contacts, invoices, bills] = await Promise.all([db.list("companies"), db.list("contacts"), db.list("invoices"), db.list("bills")]);
  const tally = (ids: Array<string | undefined>) => { const m = new Map<string, number>(); for (const id of ids) if (id) m.set(id, (m.get(id) ?? 0) + 1); return m; };
  const nContacts = tally(contacts.flatMap((c) => c.companyIds));
  const nInvoices = tally(invoices.map((i) => (i.customer.type === "company" ? i.customer.id : undefined)));
  const nBills = tally(bills.map((b) => (b.vendor.type === "company" ? b.vendor.id : undefined)));
  const groups: DuplicateGroup[] = [];
  const seen = new Set<string>();
  const collect = (reason: DuplicateGroup["reason"], keyOf: (c: Company) => string) => {
    const by = new Map<string, Company[]>();
    for (const c of companies) { const k = keyOf(c); if (k) by.set(k, [...(by.get(k) ?? []), c]); }
    for (const list of by.values()) {
      if (list.length < 2) continue;
      const sig = list.map((c) => c.id).sort().join("|");
      if (seen.has(sig)) continue;
      seen.add(sig);
      groups.push({ reason, clients: list.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((c) => ({ id: c.id, name: c.name, legalForm: c.type, status: c.status, npwp: c.npwp, fromQuickBooks: Boolean(c.qboCustomerId), createdAt: c.createdAt.slice(0, 10), contacts: nContacts.get(c.id) ?? 0, invoices: nInvoices.get(c.id) ?? 0, bills: nBills.get(c.id) ?? 0, keepsBooks: Boolean(c.entityId) })) });
    }
  };
  collect("same QuickBooks customer", (c) => c.qboCustomerId ?? "");
  collect("same tax number", (c) => (digitsOf(c.npwp).length >= 15 ? digitsOf(c.npwp) : ""));
  collect("same name", (c) => coreName(c.name));
  return groups;
}

// ---------- Merging two records of the same client ----------

export interface MergeResult {
  kept: { id: string; name: string }; removed: { id: string; name: string };
  moved: { contacts: number; timeline: number; invoices: number; bills: number; recurring: number; withholdingSlips: number; vatRows: number; files: number; engagements: number };
  /** Fields the kept record lacked and took from the other. */
  filled: string[];
  /** What happened to the books of the removed record, when it had any. */
  books?: string;
}

type Party = { type?: string; id?: string } | undefined;

/**
 * Makes one client out of two records of it: everything that names the duplicate (its contacts, its timeline, the
 * invoices and bills it is on, recurring documents, withholding slips, VAT rows, files, engagements) is moved to
 * the record that is kept, the kept record takes the details it lacked, and the duplicate is then deleted under the
 * rules of lib/company-delete.ts. Nothing of the accounting changes: a document keeps the name it was issued in.
 *
 * Books: the duplicate's books go to the kept record when it has none; when both have books, the duplicate's must
 * be empty (they go with it), otherwise the merge is refused, since which ledger survives is a person's decision.
 */
export async function mergeClients(keepId: string, duplicateId: string, by: { name: string; userId?: string; admin: boolean }): Promise<MergeResult> {
  if (keepId === duplicateId) throw new ClientError("Give two different clients: the one to keep and the duplicate.");
  const [keep, dup] = await Promise.all([db.get("companies", keepId), db.get("companies", duplicateId)]);
  if (!keep) throw new ClientError(`No client ${keepId}.`);
  if (!dup) throw new ClientError(`No client ${duplicateId}.`);
  const now = new Date().toISOString();

  // Books first: the one case that refuses, before anything is moved.
  const entities = await db.list("entities");
  const booksOf = (c: Company) => entities.find((e) => e.id === c.entityId) ?? entities.find((e) => e.crmCompanyId === c.id);
  const keepBooks = booksOf(keep), dupBooks = booksOf(dup);
  let books: string | undefined, takeBooks = false;
  if (dupBooks && keepBooks && dupBooks.id !== keepBooks.id) {
    const plan = await companyDeletePlan(dup.id);
    if (plan?.books && !plan.books.empty) throw new ClientError(`Both records keep books with history (${keepBooks.name} and ${dupBooks.name}: ${plan.books.content.join(", ")}). Which ledger stays is decided by a person in ILA Office.`);
    if (!by.admin) throw new ClientError(`${dup.name} has books (${dupBooks.name}), empty as they are: only an administrator can remove them with it.`);
    books = `The empty books of ${dup.name} were removed with it.`;
  } else if (dupBooks && !keepBooks) { takeBooks = true; books = `The books (${dupBooks.name}) now belong to ${keep.name}.`; }

  const isDup = (p: Party) => p?.type === "company" && p.id === dup.id;
  const [contacts, activities, invoices, bills, templates, slips, vat] = await Promise.all([
    db.list("contacts", { where: (c) => c.companyIds.includes(dup.id) }), db.list("activities", { where: { companyId: dup.id } }),
    db.list("invoices", { where: (i) => isDup(i.customer) }), db.list("bills", { where: (b) => isDup(b.vendor) }),
    db.list("recurring_templates", { where: (t) => { const p = t.payload as { customer?: Party; vendor?: Party } | undefined; return isDup(p?.customer) || isDup(p?.vendor); } }),
    db.list("withholding_slips", { where: (s) => s.counterparty.id === dup.id }), db.list("vat_transactions", { where: (v) => v.counterparty.id === dup.id }),
  ]);
  for (const c of contacts) await db.update("contacts", c.id, { companyIds: [...new Set(c.companyIds.map((id) => (id === dup.id ? keep.id : id)))], updatedAt: now });
  for (const a of activities) await db.update("activities", a.id, { companyId: keep.id });
  for (const i of invoices) await db.update("invoices", i.id, { customer: { ...i.customer, id: keep.id } });
  for (const b of bills) await db.update("bills", b.id, { vendor: { ...b.vendor, id: keep.id } });
  for (const t of templates) {
    const p = t.payload as { customer?: Party; vendor?: Party };
    await db.update("recurring_templates", t.id, { payload: { ...p, ...(isDup(p.customer) ? { customer: { ...p.customer, id: keep.id } } : {}), ...(isDup(p.vendor) ? { vendor: { ...p.vendor, id: keep.id } } : {}) } });
  }
  for (const s of slips) await db.update("withholding_slips", s.id, { counterparty: { ...s.counterparty, id: keep.id } });
  for (const v of vat) await db.update("vat_transactions", v.id, { counterparty: { ...v.counterparty, id: keep.id } });

  // The kept record takes what it lacked; what both have stays as the kept record has it.
  const patch: Partial<Company> = {};
  const filled: string[] = [];
  for (const k of ["npwp", "nib", "aktaNumber", "address", "region", "primaryContactId", "ownerUserId", "driveFolderUrl", "qboCustomerId", "hubspotId"] as const) {
    if (!keep[k] && dup[k]) { Object.assign(patch, { [k]: dup[k] }); filled.push(k); }
  }
  if ((keep.type === "prospect" || keep.type === "other") && dup.type !== "prospect" && dup.type !== "other") { patch.type = dup.type; filled.push("legalForm"); }
  if (keep.status !== "active" && dup.status === "active") { patch.status = "active"; filled.push("status"); }
  const tags = [...new Set([...keep.tags, ...dup.tags])];
  if (tags.length !== keep.tags.length) patch.tags = tags;
  if (dup.notes?.trim() && !keep.notes?.includes(dup.notes.trim())) patch.notes = [keep.notes?.trim(), dup.notes.trim()].filter(Boolean).join("\n\n").slice(0, 5000);
  const files = dup.attachments ?? [], engagements = dup.subscriptions ?? [];
  if (files.length) patch.attachments = [...(keep.attachments ?? []), ...files];
  if (engagements.length) patch.subscriptions = [...keep.subscriptions, ...engagements];
  if (takeBooks && dupBooks) { patch.entityId = dupBooks.id; await db.update("entities", dupBooks.id, { crmCompanyId: keep.id, updatedAt: now }); }
  await db.update("companies", keep.id, { ...patch, updatedAt: now });
  // The duplicate lets go of what moved, so deleting it removes neither the files nor the books that now belong to the other.
  await db.update("companies", dup.id, { attachments: [], subscriptions: [], ...(takeBooks ? { entityId: undefined } : {}), updatedAt: now });
  await db.insert("activities", { id: db.newId(), kind: "system", subject: `Merged with ${dup.name}`, body: `The duplicate record "${dup.name}" was merged into this one and removed.`, at: now, byUserId: by.userId, byName: by.name, companyId: keep.id });
  try {
    await deleteCompany(dup.id, { admin: by.admin });
  } catch (e) {
    if (e instanceof CompanyDeleteError) throw new ClientError(`Everything was moved to ${keep.name}, but the duplicate could not be removed: ${e.message}`);
    throw e;
  }
  return {
    kept: { id: keep.id, name: keep.name }, removed: { id: dup.id, name: dup.name }, filled, books,
    moved: { contacts: contacts.length, timeline: activities.length, invoices: invoices.length, bills: bills.length, recurring: templates.length, withholdingSlips: slips.length, vatRows: vat.length, files: files.length, engagements: engagements.length },
  };
}
