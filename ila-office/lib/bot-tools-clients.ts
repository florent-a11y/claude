/**
 * Keeping the client directory in order through a key: many clients brought in at once, the records that look like
 * the same client entered twice, merging two of them into one, and removing a record nothing depends on. Plus two
 * small things the same clean-up needs: removing a bank account that was never used, and reading who the firm's
 * emails come from.
 *
 * What a key removes here is never history. A client that is on an invoice or a bill, or whose books hold
 * anything, is kept (lib/company-delete.ts); a bank account with a statement line, a payment or an entry is kept.
 * A merge moves what names the duplicate to the record that stays, then removes the empty shell.
 */
import { z } from "zod";
import { db } from "./db";
import { company, lower, oneEntity, tool, type BotTool } from "./bot-kit";
import { BotError } from "./bot-api";
import { entityAccounts } from "./books";
import { createClients, duplicateClients, mergeClients } from "./clients";
import { CompanyDeleteError, companyDeletePlan, deleteCompany } from "./company-delete";
import { emailStatus, splitAddresses } from "./email";
import { loadMailSettings } from "./email-settings";
import { normName } from "./importers";
import { ENTITY_TYPES, type Company } from "./types";

/** The fields of a client, shared by create_client and create_clients. */
export const clientShape = {
  name: z.string().min(1).max(160), legalForm: z.enum(ENTITY_TYPES).optional().describe("pt_pma (foreign-owned PT), pt_pmdn (local PT), pt_perorangan, cv, hk_ltd, ph_opc, individual, other. Left out: recorded as a prospect."),
  status: z.enum(["lead", "active", "inactive"]).optional(), country: z.string().length(2).optional().describe("Two-letter code; ID by default."), region: z.string().max(60).optional().describe("Bali, Lombok, Jakarta…"),
  npwp: z.string().max(40).optional(), nib: z.string().max(40).optional(), address: z.string().max(400).optional(), notes: z.string().max(5000).optional(), tags: z.array(z.string().max(40)).max(12).optional(),
  quickBooksId: z.string().max(60).optional().describe("The customer's id in QuickBooks, when the client comes from there: the same customer is never brought in twice, whatever its name."),
  contact: z.object({ firstName: z.string().min(1).max(80), lastName: z.string().max(80).optional(), email: z.string().max(254).optional(), phone: z.string().max(40).optional() }).optional(),
};

/** One client by id or name: part of a name works when it fits only one. */
async function oneClient(ref: string): Promise<Company> {
  const all = await db.list("companies");
  const wanted = normName(ref);
  const exact = all.filter((c) => c.id === ref || normName(c.name) === wanted);
  const found = exact.length ? exact : wanted ? all.filter((c) => normName(c.name).includes(wanted)) : [];
  if (found.length === 0) throw new BotError(`No client "${ref}" in the directory (see search_records with kind clients).`, 404);
  if (found.length > 1) throw new BotError(`"${ref}" fits several clients: ${found.slice(0, 6).map((c) => `${c.name} (${c.id})`).join(", ")}. Give the id.`, 409);
  return found[0];
}

export const CLIENT_TOOLS = [
  tool({
    name: "create_clients", scopes: ["clients"], write: true, weight: (i: { clients: unknown[] }) => i.clients.length / 10,
    description: "Creates many clients in one call, up to 200, each with its primary contact when given: for bringing a customer list over from another system. Each one is checked on its own: a client already in the directory (the same name, or the same QuickBooks customer) is reported under `skipped` with the id of the one that exists, one that cannot be created under `failed` with the reason, and the rest are created. Safe to send again: nothing is created twice. Books are not created here: for a client whose books the firm keeps, use create_client with keepBooks.",
    input: z.object({ clients: z.array(z.object(clientShape)).min(1).max(200) }),
    run: async (key, i) => {
      const r = await createClients(i.clients.map(({ quickBooksId, ...c }) => ({ ...c, qboCustomerId: quickBooksId })), { name: `${key.label} (API key)`, apiKey: true });
      return { sent: i.clients.length, created: r.created.length, skipped: r.skipped.length, failed: r.failed.length, clients: r.created.map((c) => ({ id: c.id, name: c.name })), skippedList: r.skipped, failedList: r.failed, note: r.created.some((c) => c.contactId) && !key.anyRecipient ? "Contacts entered here are marked as entered by this key: documents go to their address once a person has confirmed them in ILA Office." : undefined };
    },
  }),
  tool({
    name: "duplicate_clients", scopes: ["read"],
    description: "Clients that look like the same one entered twice: the same name once the legal form and the punctuation are set aside, the same tax number, or the same QuickBooks customer. Each comes with what hangs on it (contacts, invoices, bills, whether the firm keeps its books), so the record to keep is the one with history. These are candidates to show the person, not a verdict: two real companies can share a name.",
    input: z.object({ limit: z.number().int().min(1).max(200).optional().describe("How many groups to return (50 by default).") }),
    run: async (_key, i) => {
      const groups = await duplicateClients();
      return { groups: groups.length, clientsInGroups: groups.reduce((t, g) => t + g.clients.length, 0), returned: Math.min(groups.length, i.limit ?? 50), duplicates: groups.slice(0, i.limit ?? 50) };
    },
  }),
  tool({
    name: "merge_clients", scopes: ["admin"], write: true, destructive: true,
    description: "Makes one client out of two records of the same client. Everything that names the duplicate (its contacts, its timeline, the invoices and bills it is on, recurring documents, withholding slips, files) moves to the record that is kept; the kept record takes the details it lacked; the duplicate is then removed. A document keeps the customer name it was issued with. Refused when both records keep books with history. This cannot be undone: show the person both records and get a clear yes first.",
    input: z.object({ keep: z.string().min(1).max(200).describe("The record to keep: id or name."), duplicate: z.string().min(1).max(200).describe("The record to merge into it and remove: id or name.") }),
    run: async (key, i) => {
      const [keep, dup] = [await oneClient(i.keep), await oneClient(i.duplicate)];
      if (keep.id === dup.id) throw new BotError(`"${i.keep}" and "${i.duplicate}" are the same record (${keep.name}). When two clients share a name, give their ids.`);
      const r = await mergeClients(keep.id, dup.id, { name: `${key.label} (API key)`, admin: true });
      return { merged: true, ...r };
    },
  }),
  tool({
    name: "delete_client", scopes: ["admin"], write: true, destructive: true,
    description: "Removes a client from the directory when nothing depends on it: a test record, an empty duplicate. Its contacts stay, unlinked. A client that is on an invoice, a bill or a recurring document, or whose books hold anything, is never deleted: the answer says why, and with `deactivateIfKept` true it is set inactive instead. To fold a duplicate that has history into the right record, use merge_clients. This cannot be undone.",
    input: z.object({ client: z.string().min(1).max(200).describe("Id or name."), deactivateIfKept: z.boolean().optional() }),
    run: async (key, i) => {
      const c = await oneClient(i.client);
      const plan = await companyDeletePlan(c.id);
      if (plan && plan.blockers.length > 0) {
        if (!i.deactivateIfKept) throw new BotError(`${c.name} is kept. ${plan.blockers.join(" ")} Give \`deactivateIfKept\` true to set it inactive instead.`, 409);
        const now = new Date().toISOString();
        if (c.status !== "inactive") {
          await db.update("companies", c.id, { status: "inactive", updatedAt: now });
          await db.insert("activities", { id: db.newId(), kind: "system", subject: "Company set inactive", at: now, byName: `${key.label} (API key)`, companyId: c.id });
        }
        return { deleted: false, deactivated: true, client: c.name, keptBecause: plan.blockers };
      }
      try {
        const r = await deleteCompany(c.id, { admin: true });
        return { deleted: true, client: r.name, contactsUnlinked: r.contactsUnlinked, emptyBooksRemoved: r.booksDeleted };
      } catch (e) {
        if (e instanceof CompanyDeleteError) throw new BotError(e.message, 409);
        throw e;
      }
    },
  }),
  tool({
    name: "remove_bank_account", scopes: ["admin"], write: true, destructive: true,
    description: "Removes a bank or cash account that was never used (one created by mistake, or for a test), with the ledger account that was created for it. An account with a statement line, a payment, a journal entry or a signed-off reconciliation is never removed: the answer says what it holds, and with `deactivateIfUsed` true it is set inactive instead, which takes it out of the lists.",
    input: z.object({ company, bankAccount: z.string().min(1).max(200).describe("Name or id."), deactivateIfUsed: z.boolean().optional() }),
    run: async (_key, i) => {
      const e = await oneEntity(i.company);
      const all = await db.list("bank_accounts", { where: { entityId: e.id } });
      const wanted = lower(i.bankAccount);
      const exact = all.filter((b) => b.id === i.bankAccount || lower(b.name) === wanted);
      const found = exact.length ? exact : all.filter((b) => lower(b.name).includes(wanted));
      if (found.length === 0) throw new BotError(`${e.name} has no bank account "${i.bankAccount}" (see bank_accounts).`, 404);
      if (found.length > 1) throw new BotError(`"${i.bankAccount}" fits several bank accounts: ${found.map((b) => b.name).join(", ")}.`, 409);
      const bank = found[0];
      const [lines, payments, entries, templates, accounts] = await Promise.all([
        db.count("bank_transactions", { bankAccountId: bank.id }), db.list("payments", { where: (p) => p.entityId === e.id && (p.bankAccountId === bank.id || p.toBankAccountId === bank.id) }),
        db.list("journal_entries", { where: (j) => j.entityId === e.id && j.lines.some((l) => l.accountId === bank.accountId) }),
        db.list("recurring_templates", { where: (t) => t.entityId === e.id && (t.payload as { bankAccountId?: string } | undefined)?.bankAccountId === bank.id }), entityAccounts(e.id),
      ]);
      const n = (count: number, one: string, many: string) => (count ? [`${count} ${count === 1 ? one : many}`] : []);
      const holds = [...n(lines, "statement line", "statement lines"), ...n(payments.length, "payment", "payments"), ...n(entries.length, "journal entry on its ledger account", "journal entries on its ledger account"), ...n(templates.length, "recurring document", "recurring documents"), ...(bank.reconciledThrough || bank.reconciliations?.length ? ["a signed-off reconciliation"] : [])];
      if (holds.length > 0) {
        if (!i.deactivateIfUsed) throw new BotError(`${bank.name} is kept: it holds ${holds.join(", ")}. Give \`deactivateIfUsed\` true to set it inactive instead.`, 409);
        if (bank.active) await db.update("bank_accounts", bank.id, { active: false });
        return { removed: false, deactivated: true, company: e.name, bankAccount: bank.name, keptBecauseItHolds: holds };
      }
      await db.remove("bank_accounts", bank.id);
      // The ledger account goes too when it was made for this bank account and nothing else is on it.
      const gl = accounts.find((a) => a.id === bank.accountId);
      const madeForIt = gl && !gl.isSystem && gl.name === bank.name && !all.some((b) => b.id !== bank.id && b.accountId === gl.id);
      if (madeForIt) await db.remove("accounts", gl.id);
      return { removed: true, company: e.name, bankAccount: bank.name, ledgerAccountRemoved: madeForIt ? `${gl.code} ${gl.name}` : undefined, ledgerAccountKept: !madeForIt && gl ? `${gl.code} ${gl.name}` : undefined };
    },
  }),
  tool({
    name: "mail_identity", scopes: ["send", "read"],
    description: "Who the firm's emails come from: whether a mailbox is connected, the sender's name and address, where replies go, and how many addresses are copied on every message. The sender address and the reply-to address are set by a person in ILA Office under Settings, Email; no tool changes them.",
    input: z.object({}),
    run: async () => {
      const [status, settings] = await Promise.all([emailStatus(), loadMailSettings()]);
      if (!status.configured) return { connected: false, note: "No mailbox is connected: nothing can be sent. An administrator connects one in ILA Office under Settings, Email." };
      return { connected: true, sendsFrom: status.from, senderName: settings?.fromName, repliesGoTo: settings?.replyTo ?? status.from, replyToIsSet: Boolean(settings?.replyTo), mailbox: settings && settings.fromAddress && settings.fromAddress !== settings.user ? `${settings.user} (sending as its alias)` : undefined, copiedOnEveryMessage: splitAddresses(settings?.bcc).length || undefined, lastTestOk: settings?.lastTest?.ok, changedBy: "A person, in ILA Office under Settings, Email (sender address and \"Replies go to\")." };
    },
  }),
] as unknown as BotTool<never>[];
