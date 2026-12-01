/**
 * Outgoing email: invoices, payment receipts, the test message of the settings page.
 *
 * Mail goes out through the mailbox connected under Settings → Email (lib/email-settings.ts): a Google Workspace or
 * Gmail mailbox, or any SMTP server, so messages come from the team's own address and show in its Sent folder.
 * Without one, the Resend service is used when RESEND_API_KEY and EMAIL_FROM are set (the earlier arrangement).
 * With neither, nothing is sent: callers check `emailStatus()` and fall back to a mailto: link.
 *
 * Every address is checked here, before any transport sees it: one plain address each, no display names, comments,
 * groups or line breaks. What a form or a bot sends as a recipient can therefore never be read as anything else.
 */
import nodemailer from "nodemailer";
import { loadMailSettings, mailPassword, type MailSettings } from "./email-settings";

export interface EmailAttachment { filename: string; content: Buffer; contentType?: string }
export interface EmailInput { to: string[]; cc?: string[]; /** Left out: the copy address of the settings. */ bcc?: string[]; replyTo?: string; subject: string; text: string; html?: string; attachments?: EmailAttachment[] }
export interface EmailStatus { configured: boolean; via: "smtp" | "resend" | null; /** The address messages are sent from. */ from: string }

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** One plain email address ("name@example.com"), at most 254 characters. */
export function isEmailAddress(value: string): boolean {
  return value.length <= 254 && ADDRESS.test(value);
}

/** Trims a list of addresses, drops the empty ones and refuses anything that is not one plain address. */
export function cleanAddresses(list: readonly string[] | undefined, what: string): string[] {
  const out = (list ?? []).map((s) => s.trim()).filter(Boolean);
  for (const a of out) if (!isEmailAddress(a)) throw new Error(`${what}: "${a.replace(/[\x00-\x1f]+/g, " ").slice(0, 80)}" is not an email address.`);
  return [...new Set(out)];
}

/** "a@x.com, b@y.com" → the addresses. */
export function splitAddresses(text: string | undefined): string[] {
  return (text ?? "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
}

function resendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

/** Whether mail can be sent, through what, and from which address. */
export async function emailStatus(settings?: MailSettings | null): Promise<EmailStatus> {
  const smtp = settings === undefined ? await loadMailSettings() : settings;
  if (smtp) return { configured: true, via: "smtp", from: smtp.fromAddress || smtp.user };
  if (resendConfigured()) return { configured: true, via: "resend", from: process.env.EMAIL_FROM ?? "" };
  return { configured: false, via: null, from: "" };
}

/** Addresses copied on every outgoing message when the caller names none: the settings' copy address, else EMAIL_BCC. */
function defaultBcc(settings: MailSettings | null): string[] {
  return splitAddresses(settings ? settings.bcc : process.env.EMAIL_BCC);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
}

/** Plain text → simple HTML paragraphs (blank line = new paragraph, single newline = line break). */
export function textToHtml(text: string): string {
  const paras = text.trim().split(/\n{2,}/).map((p) => `<p style="margin:0 0 12px">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`);
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#15202b">${paras.join("")}</div>`;
}

/** The connection to an SMTP server. A server on this machine (tests) is spoken to without TLS; every other one with it. */
export function smtpTransport(s: Pick<MailSettings, "host" | "port" | "user">, password: string) {
  const local = s.host === "127.0.0.1" || s.host === "localhost";
  return nodemailer.createTransport({
    host: s.host, port: s.port, secure: !local && s.port === 465, requireTLS: !local && s.port !== 465, ignoreTLS: local,
    auth: { user: s.user, pass: password }, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
}

/** What a mail server's refusal means for the person connecting or sending, in plain words. */
export function explainMailError(e: unknown, s?: Pick<MailSettings, "provider" | "host" | "user">): string {
  const err = e as { code?: string; responseCode?: number; message?: string };
  const google = s?.provider === "gmail";
  if (err.code === "EAUTH" || err.responseCode === 535 || err.responseCode === 534) {
    return google
      ? `Google refused the sign-in for ${s?.user}. Use an app password of that mailbox (16 letters, created under Google Account, Security, 2-Step Verification, App passwords), not its normal password. If app passwords are not offered, the Workspace administrator has to allow them.`
      : `The mail server refused the user name or the password${s?.user ? ` of ${s.user}` : ""}.`;
  }
  if (err.code === "ETIMEDOUT" || err.code === "ECONNECTION" || err.code === "ESOCKET" || err.code === "EDNS" || err.code === "ECONNREFUSED") return `The mail server${s?.host ? ` ${s.host}` : ""} could not be reached. Check the server name and the port.`;
  if (err.responseCode === 550 || err.responseCode === 553) return `The mail server refused the message: ${String(err.message ?? "").slice(0, 200)}`;
  return `The message could not be sent: ${String(err.message ?? e).slice(0, 240)}`;
}

export async function sendEmail(input: EmailInput): Promise<{ id?: string; via: "smtp" | "resend"; from: string }> {
  const settings = await loadMailSettings();
  const status = await emailStatus(settings);
  if (!status.configured) throw new Error("Email is not connected: an administrator connects the mailbox under Settings, Email.");
  const to = cleanAddresses(input.to, "To");
  if (to.length === 0) throw new Error("A recipient email address is required.");
  const cc = cleanAddresses(input.cc, "CC");
  const bcc = cleanAddresses(input.bcc ?? defaultBcc(settings), "Copy address").filter((a) => !to.includes(a) && !cc.includes(a));
  const subject = input.subject.replace(/[\r\n]+/g, " ").trim().slice(0, 300);
  if (!subject) throw new Error("The message needs a subject.");
  const html = input.html ?? textToHtml(input.text);

  if (settings) {
    const password = mailPassword(settings);
    if (!password) throw new Error("The password of the connected mailbox can no longer be read (the encryption key of this installation changed). Connect the mailbox again under Settings, Email.");
    const replyTo = cleanAddresses([input.replyTo ?? settings.replyTo ?? ""], "Reply-to")[0];
    const from = settings.fromAddress || settings.user;
    try {
      const sent = await smtpTransport(settings, password).sendMail({
        from: { name: (settings.fromName ?? "").replace(/[\r\n"<>]+/g, " ").trim(), address: from }, to, cc, bcc, replyTo, subject, text: input.text, html,
        attachments: input.attachments?.map((a) => ({ filename: a.filename.replace(/[\r\n"\\/]+/g, "_"), content: a.content, contentType: a.contentType })),
      });
      return { id: sent.messageId, via: "smtp", from };
    } catch (e) {
      throw new Error(explainMailError(e, settings));
    }
  }

  const replyTo = cleanAddresses([input.replyTo ?? process.env.EMAIL_REPLY_TO ?? ""], "Reply-to")[0];
  const body = {
    from: process.env.EMAIL_FROM ?? "", to, cc, bcc, reply_to: replyTo, subject, text: input.text, html,
    attachments: input.attachments?.map((a) => ({ filename: a.filename, content: a.content.toString("base64"), content_type: a.contentType })),
  };
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Email service error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = (await res.json().catch(() => ({}))) as { id?: string };
  return { id: data.id, via: "resend", from: status.from };
}

export function mailtoLink(to: string, subject: string, body: string, cc?: string): string {
  const p = new URLSearchParams();
  if (cc) p.set("cc", cc);
  p.set("subject", subject);
  p.set("body", body);
  return `mailto:${encodeURIComponent(to)}?${p.toString().replace(/\+/g, "%20")}`;
}
