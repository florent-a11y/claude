import { db } from "./db";
import { fullName } from "./util";
import type { Invoice } from "./types";

/**
 * Who a document about an invoice is sent to, and how the message greets them: the email on the invoice, else the
 * directory contact (the company's primary contact for a company), greeted by first name. This is "the address on
 * record" that an API key is held to (lib/bot-api.ts).
 */
export async function invoiceRecipient(invoice: Pick<Invoice, "customer">): Promise<{ to: string; greetingName: string; /** The address comes from a contact an API key entered (name of the key): no person has confirmed it. */ enteredByApiKey?: string }> {
  let to = invoice.customer.email ?? "";
  let greetingName = invoice.customer.name;
  let enteredByApiKey: string | undefined;
  const fromContact = (c: { email?: string; addedByApiKey?: string }) => { if (!to && c.email) { to = c.email; enteredByApiKey = c.addedByApiKey; } };
  if (invoice.customer.type === "contact" && invoice.customer.id) {
    const c = await db.get("contacts", invoice.customer.id);
    if (c) { fromContact(c); greetingName = c.firstName || fullName(c) || greetingName; }
  } else if (invoice.customer.type === "company" && invoice.customer.id) {
    const co = await db.get("companies", invoice.customer.id);
    const c = co?.primaryContactId ? await db.get("contacts", co.primaryContactId) : null;
    if (c) { fromContact(c); greetingName = c.firstName || greetingName; }
  }
  return { to: to.trim(), greetingName, enteredByApiKey };
}
