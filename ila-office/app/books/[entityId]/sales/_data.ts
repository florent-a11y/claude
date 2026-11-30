import { db } from "@/lib/db";
import { fullName } from "@/lib/util";
import { defaultSettlementNotes, resolveInvoiceSettings } from "@/lib/invoice-settings";
import { invoiceBanks } from "@/lib/invoice-settings-services";
import type { CustomerOpt, InvoiceFormDefaults, ServiceOpt } from "./InvoiceForm";
import type { Entity, Invoice } from "@/lib/types";

/** Customers come from the CRM: companies first (the entity's own client excluded when billing from a client's books is unusual), then contacts. */
export async function customerOptions(): Promise<CustomerOpt[]> {
  const [companies, contacts] = await Promise.all([db.list("companies", { orderBy: "name" }), db.list("contacts", { orderBy: "lastName" })]);
  const contactById = new Map(contacts.map((c) => [c.id, c]));
  const out: CustomerOpt[] = companies.map((c) => ({ key: `company:${c.id}`, type: "company", id: c.id, name: c.name, email: c.primaryContactId ? contactById.get(c.primaryContactId)?.email : undefined, npwp: c.npwp, address: c.address }));
  for (const c of contacts) out.push({ key: `contact:${c.id}`, type: "contact", id: c.id, name: fullName(c) || c.email || c.id, email: c.email });
  return out;
}

export async function serviceOptions(entity: Entity): Promise<ServiceOpt[]> {
  if (!entity.isOwn) return [];
  const services = await db.list("services", { where: { active: true }, orderBy: "sortOrder" });
  return services.map((s) => ({ id: s.id, name: s.name, priceIDR: s.priceIDR, priceUSD: s.priceUSD, priceEUR: s.priceEUR, taxTreatment: s.taxTreatment }));
}

/** The settlement notes a new invoice starts with: the entity's own (invoice settings), else built from its bank accounts. */
export async function defaultPaymentInstructions(entityId: string): Promise<string> {
  const [entity, banks] = await Promise.all([db.get("entities", entityId), invoiceBanks(entityId)]);
  if (!entity) return "";
  return defaultSettlementNotes(entity, banks);
}

/** What the invoice form needs from the invoice settings. */
export function invoiceFormDefaults(entity: Entity): InvoiceFormDefaults {
  const s = resolveInvoiceSettings(entity);
  return { pricesIncludeTax: s.pricesIncludeTax, dueDays: s.dueDays, dueDaysKind: s.dueDaysKind, notes: s.defaultNotes, taxLabel: s.taxLabel };
}

/**
 * Who a document about an invoice is sent to, and how the message greets them: the email on the invoice, else the
 * directory contact (the company's primary contact for a company), greeted by first name.
 */
export async function invoiceRecipient(invoice: Pick<Invoice, "customer">): Promise<{ to: string; greetingName: string }> {
  let to = invoice.customer.email ?? "";
  let greetingName = invoice.customer.name;
  if (invoice.customer.type === "contact" && invoice.customer.id) {
    const c = await db.get("contacts", invoice.customer.id);
    if (c) { to = to || c.email || ""; greetingName = c.firstName || fullName(c) || greetingName; }
  } else if (invoice.customer.type === "company" && invoice.customer.id) {
    const co = await db.get("companies", invoice.customer.id);
    const c = co?.primaryContactId ? await db.get("contacts", co.primaryContactId) : null;
    if (c) { to = to || c.email || ""; greetingName = c.firstName || greetingName; }
  }
  return { to, greetingName };
}
