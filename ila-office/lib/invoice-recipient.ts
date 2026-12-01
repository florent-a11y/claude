import { db } from "./db";
import { fullName } from "./util";
import type { Invoice } from "./types";

/**
 * Who a document about an invoice is sent to, and how the message greets them: the email on the invoice, else the
 * directory contact (the company's primary contact for a company), greeted by first name. This is "the address on
 * record" that an API key is held to (lib/bot-api.ts).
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
  return { to: to.trim(), greetingName };
}
