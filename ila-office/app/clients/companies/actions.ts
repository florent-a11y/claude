"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { can, requirePermission, type SessionUser } from "@/lib/auth";
import { CompanyDeleteError, deleteCompany, type CompanyDeleteResult } from "@/lib/company-delete";
import { db } from "@/lib/db";
import { nowISO, todayISO } from "@/lib/dates";
import { bool, num, str } from "@/lib/util";
import { ENTITY_TYPES, type Company } from "@/lib/types";
import { logActivity, parseTags } from "../_lib/server";
import { companyNeedsBooks, ensureBooksForCompany, syncLegalDetails } from "@/app/settings/entities/create-entity";

const schema = z.object({
  name: z.string().min(1).max(160),
  type: z.enum([...ENTITY_TYPES, "prospect"]),
  country: z.string().length(2),
  region: z.string().max(60).optional(),
  npwp: z.string().max(40).optional(),
  nib: z.string().max(40).optional(),
  aktaNumber: z.string().max(80).optional(),
  address: z.string().max(400).optional(),
  primaryContactId: z.string().optional(),
  status: z.enum(["lead", "active", "inactive"]),
  ownerUserId: z.string().optional(),
  driveFolderUrl: z.url().optional(),
  qboCustomerId: z.string().max(40).optional(),
  hubspotId: z.string().max(40).optional(),
  tags: z.array(z.string().max(40)),
  notes: z.string().max(5000).optional(),
});

function read(fd: FormData) {
  return schema.parse({
    name: str(fd, "name"), type: str(fd, "type") ?? "prospect", country: (str(fd, "country") ?? "ID").toUpperCase(), region: str(fd, "region"),
    npwp: str(fd, "npwp"), nib: str(fd, "nib"), aktaNumber: str(fd, "aktaNumber"), address: str(fd, "address"), primaryContactId: str(fd, "primaryContactId"),
    status: str(fd, "status") ?? "lead", ownerUserId: str(fd, "ownerUserId"), driveFolderUrl: str(fd, "driveFolderUrl"), qboCustomerId: str(fd, "qboCustomerId"),
    hubspotId: str(fd, "hubspotId"), tags: parseTags(str(fd, "tags")), notes: str(fd, "notes"),
  });
}

async function linkPrimaryContact(companyId: string, contactId?: string) {
  if (!contactId) return;
  const c = await db.get("contacts", contactId);
  if (c && !c.companyIds.includes(companyId)) await db.update("contacts", contactId, { companyIds: [...c.companyIds, companyId], updatedAt: nowISO() });
}

/**
 * "ILA keeps the books" ticked on the company form: the company gets its set of books (entity + standard chart of
 * accounts, default tax profile) or is linked to the books that already exist for it, whatever its status or type
 * (a lead, even a prospect: the box is the user's decision). Allowed to everyone who may write the directory; an empty
 * set of books is harmless. Never throws: the company is saved either way, the result is the flash for its page.
 */
async function keepBooks(company: Company, user: SessionUser): Promise<string> {
  try {
    const { entity, created } = await ensureBooksForCompany(company);
    await logActivity({ kind: "system", subject: created ? "Books created" : "Books linked", body: created ? `Entity ${entity.name} with the standard chart of accounts and the default tax profile` : `Existing entity ${entity.name}`, user, companyId: company.id, entityId: entity.id });
    return `?ok=${encodeURIComponent(created ? `Books created: ${company.name} is now available under Books, Tax and Payroll.` : `Linked to the existing books ${entity.name}: no second set was created.`)}`;
  } catch (e) {
    return `?error=${encodeURIComponent(`The company is saved, but its books were not created: ${e instanceof Error ? e.message : String(e)}`)}`;
  }
}

/** One creation, both records: with "ILA keeps the books" ticked the new company gets its books in the same step. */
export async function createCompany(fd: FormData) {
  const user = await requirePermission("crm:write");
  const v = read(fd);
  const company: Company = { id: db.newId(), ...v, ownerUserId: v.ownerUserId || user.id, subscriptions: [], createdAt: nowISO() };
  await db.insert("companies", company);
  await linkPrimaryContact(company.id, v.primaryContactId);
  await logActivity({ kind: "system", subject: "Company created", user, companyId: company.id, contactId: v.primaryContactId });
  const flash = bool(fd, "keepBooks") ? await keepBooks(company, user) : "";
  revalidatePath("/clients/companies");
  revalidatePath("/settings/entities");
  redirect(`/clients/companies/${company.id}${flash}`);
}

/**
 * Saves the company; while it has no books the "ILA keeps the books" box creates them, and once it has books the legal
 * details changed here (name, NPWP, NIB, deed, address, region, Drive folder) are copied to its entity.
 */
export async function updateCompany(id: string, fd: FormData) {
  const user = await requirePermission("crm:write");
  const current = await db.get("companies", id);
  if (!current) throw new Error("Company not found");
  const v = read(fd);
  const company = await db.update("companies", id, { ...v, ownerUserId: v.ownerUserId || undefined, updatedAt: nowISO() });
  await linkPrimaryContact(id, v.primaryContactId);
  let flash = "";
  if (company?.entityId) await syncLegalDetails({ company, before: current });
  else if (company && bool(fd, "keepBooks")) flash = await keepBooks(company, user);
  revalidatePath("/clients/companies");
  revalidatePath("/settings/entities");
  revalidatePath(`/clients/companies/${id}`);
  redirect(`/clients/companies/${id}${flash}`);
}

const subSchema = z.object({
  serviceId: z.string().optional(), label: z.string().min(1).max(160), amount: z.number().min(0), currency: z.string().length(3),
  cadence: z.enum(["monthly", "quarterly", "annual"]), startedAt: z.iso.date(),
});

export async function addSubscription(companyId: string, fd: FormData) {
  const user = await requirePermission("crm:write");
  const company = await db.get("companies", companyId);
  if (!company) throw new Error("Company not found");
  const v = subSchema.parse({
    serviceId: str(fd, "serviceId"), label: str(fd, "label"), amount: num(fd, "amount"), currency: (str(fd, "currency") ?? "IDR").toUpperCase(),
    cadence: str(fd, "cadence") ?? "monthly", startedAt: str(fd, "startedAt") ?? todayISO(),
  });
  const sub: Company["subscriptions"][number] = { serviceId: v.serviceId ?? "", label: v.label, amount: v.amount, currency: v.currency, cadence: v.cadence, startedAt: v.startedAt };
  await db.update("companies", companyId, { subscriptions: [...company.subscriptions, sub], updatedAt: nowISO() });
  await logActivity({ kind: "status", subject: `Subscription added: ${v.label}`, body: `${v.currency} ${v.amount} ${v.cadence} from ${v.startedAt}`, user, companyId });
  revalidatePath(`/clients/companies/${companyId}`);
}

export async function endSubscription(companyId: string, index: number, fd: FormData) {
  const user = await requirePermission("crm:write");
  const company = await db.get("companies", companyId);
  if (!company) throw new Error("Company not found");
  const subs = [...company.subscriptions];
  const sub = subs[index];
  if (!sub) throw new Error("Subscription not found");
  const endedAt = str(fd, "endedAt") ?? todayISO();
  subs[index] = { ...sub, endedAt };
  await db.update("companies", companyId, { subscriptions: subs, updatedAt: nowISO() });
  await logActivity({ kind: "status", subject: `Subscription ended: ${sub.label}`, body: `Ended ${endedAt}`, user, companyId });
  revalidatePath(`/clients/companies/${companyId}`);
}

export async function removeSubscription(companyId: string, index: number) {
  await requirePermission("crm:write");
  const company = await db.get("companies", companyId);
  if (!company) throw new Error("Company not found");
  await db.update("companies", companyId, { subscriptions: company.subscriptions.filter((_, i) => i !== index), updatedAt: nowISO() });
  revalidatePath(`/clients/companies/${companyId}`);
}

/**
 * Admin: one set of books per active client company that has a legal form and no entity yet (prospects skipped).
 * A company whose books already exist (an entity pointing at it, or the one unlinked entity with the same name or
 * NPWP) is linked to them instead of getting a duplicate; see ensureBooksForCompany.
 */
export async function createBooksForCompanies() {
  const user = await requirePermission("admin");
  const [companies, entities] = await Promise.all([db.list("companies", { orderBy: "name" }), db.list("entities")]);
  let created = 0, linked = 0;
  const failed: string[] = [];
  for (const c of companies.filter(companyNeedsBooks)) {
    try {
      const made = await ensureBooksForCompany(c, entities);
      if (!made.created) { linked++; continue; }
      await logActivity({ kind: "system", subject: "Books created", body: `Entity ${made.entity.name} with the standard chart of accounts`, user, companyId: c.id, entityId: made.entity.id });
      created++;
    } catch (e) {
      failed.push(`${c.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  revalidatePath("/clients/companies");
  revalidatePath("/settings/entities");
  revalidatePath("/books");
  const parts = [`${created} set${created === 1 ? "" : "s"} of books created`, ...(linked ? [`${linked} linked to existing books`] : []), ...(failed.length ? [`${failed.length} failed (${failed.slice(0, 3).join("; ")})`] : [])];
  redirect(`/clients/companies?${failed.length ? "error" : "ok"}=${encodeURIComponent(parts.join(", ") + ". Review each entity's tax profile in Settings → Entities, then import its QuickBooks data from Settings → Import.")}`);
}

/**
 * Deletes a company from the directory (rules in lib/company-delete.ts): refused while an invoice, a bill or books
 * with history depend on it, and its empty books go with it only for an administrator. The confirmation page shows
 * what goes before this runs; a refusal comes back to that page.
 */
export async function deleteCompanyAction(id: string) {
  const user = await requirePermission("crm:write");
  let result: CompanyDeleteResult;
  try {
    result = await deleteCompany(id, { admin: can(user, "admin") });
  } catch (e) {
    if (!(e instanceof CompanyDeleteError)) throw e;
    redirect(`/clients/companies/${id}/delete?error=${encodeURIComponent(e.message)}`);
  }
  revalidatePath("/clients/companies");
  revalidatePath("/clients/contacts");
  if (result.booksDeleted) { revalidatePath("/settings/entities"); revalidatePath("/books"); revalidatePath("/tax"); }
  const also = [
    result.booksDeleted ? `its empty books (${result.booksDeleted})` : "",
    result.activitiesRemoved ? `${result.activitiesRemoved} timeline entr${result.activitiesRemoved === 1 ? "y" : "ies"}` : "",
    result.filesRemoved ? `${result.filesRemoved} file${result.filesRemoved === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  const kept = result.contactsUnlinked ? ` ${result.contactsUnlinked} contact${result.contactsUnlinked === 1 ? " stays" : "s stay"} in the directory.` : "";
  redirect(`/clients/companies?ok=${encodeURIComponent(`${result.name} was deleted${also.length ? `, with ${also.join(", ")}` : ""}.${kept}`)}`);
}

/** The alternative offered when a company cannot be deleted: it stays, with its history, as Inactive. */
export async function setCompanyInactive(id: string) {
  const user = await requirePermission("crm:write");
  const company = await db.get("companies", id);
  if (!company) throw new Error("Company not found");
  if (company.status !== "inactive") {
    await db.update("companies", id, { status: "inactive", updatedAt: nowISO() });
    await logActivity({ kind: "status", subject: "Set to inactive", user, companyId: id });
  }
  revalidatePath("/clients/companies");
  revalidatePath(`/clients/companies/${id}`);
  redirect(`/clients/companies/${id}?ok=${encodeURIComponent(`${company.name} is now inactive: it stays in the directory with its history and no longer counts as an active client.`)}`);
}
