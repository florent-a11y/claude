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
import { ENTITY_TYPES, type Company, type Contact, type Entity } from "./types";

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
}
export interface NewClient { company: Company; contact?: Contact; contactCreated: boolean; books?: Entity; booksCreated: boolean }

const same = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLowerCase() === b.trim().replace(/\s+/g, " ").toLowerCase();
const text = (v: string | undefined, max: number) => (v ?? "").replace(/\r\n?/g, "\n").trim().slice(0, max) || undefined;

export async function createClient(input: NewClientInput, by: { name: string; userId?: string; /** The caller is a program holding an API key: a contact it enters is marked as such. */ apiKey?: boolean }): Promise<NewClient> {
  const name = (input.name ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
  if (!name) throw new ClientError("The client needs a name.");
  if (input.legalForm && !ENTITY_TYPES.includes(input.legalForm)) throw new ClientError(`Unknown legal form "${input.legalForm}". Use one of: ${ENTITY_TYPES.join(", ")}.`);
  const country = (input.country ?? "ID").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ClientError("The country is a two-letter code (ID, HK, FR…).");
  const existing = (await db.list("companies", { where: (c) => same(c.name, name) }))[0];
  if (existing) throw new ClientError(`A client named "${existing.name}" already exists.`, existing.id);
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
    notes: text(input.notes, 5000), createdAt: now,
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
