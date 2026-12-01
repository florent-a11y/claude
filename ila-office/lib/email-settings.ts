/**
 * The mailbox the application sends from (Settings → Email): a Google Workspace or Gmail mailbox, or any SMTP
 * server. One for the installation. Stored in `settings` under `email:smtp`; the password is kept sealed
 * (lib/secret-box.ts) and never leaves the server: pages get `MailSettingsView`, which has no password at all.
 *
 * Google: the mailbox signs in to smtp.gmail.com with an app password (Google Account → Security → 2-Step
 * Verification → App passwords), which works for sending only as long as it is not revoked there. Messages are
 * sent as that mailbox and appear in its Sent folder.
 */
import { db } from "./db";
import { openText, sealText } from "./secret-box";

export const MAIL_SETTINGS_KEY = "email:smtp";
const PURPOSE = "mail-password";
export const GMAIL_HOST = "smtp.gmail.com";
export const GMAIL_PORT = 465;

export type MailProvider = "gmail" | "smtp";
export interface MailSettings {
  provider: MailProvider; host: string; port: number;
  /** The mailbox that signs in; also the sender unless `fromAddress` names an alias of it. */
  user: string;
  /** Sealed. */
  password: string;
  fromName?: string; fromAddress?: string; replyTo?: string;
  /** Addresses copied (BCC) on every message, comma-separated. */
  bcc?: string;
  updatedAt: string; updatedByName?: string;
  lastTest?: { at: string; ok: boolean; to?: string; message?: string };
}
export type MailSettingsView = Omit<MailSettings, "password">;

function valid(v: unknown): v is MailSettings {
  const s = v as Partial<MailSettings> | null;
  return Boolean(s && typeof s === "object" && typeof s.host === "string" && typeof s.user === "string" && typeof s.password === "string" && typeof s.port === "number");
}

export async function loadMailSettings(): Promise<MailSettings | null> {
  const v = (await db.get("settings", MAIL_SETTINGS_KEY))?.value;
  return valid(v) ? v : null;
}

/** The settings without the password, for pages. */
export function viewOf(s: MailSettings | null): MailSettingsView | null {
  if (!s) return null;
  const { password: _password, ...view } = s;
  return view;
}

/** The mailbox password in clear, for the transport only; null when it can no longer be opened. */
export function mailPassword(s: Pick<MailSettings, "password">): string | null {
  return openText(s.password, PURPOSE);
}

export interface MailSettingsInput {
  provider: MailProvider; host?: string; port?: number; user: string;
  /** Left empty: the password already stored is kept (same mailbox and server only). */
  password?: string;
  fromName?: string; fromAddress?: string; replyTo?: string; bcc?: string;
}

/** A Google app password is shown in four groups of four letters: the spaces are not part of it. */
export function normalisePassword(provider: MailProvider, password: string): string {
  return provider === "gmail" ? password.replace(/\s+/g, "") : password;
}

/**
 * The settings as they would be stored, with the password to try. Throws with a message for the form when
 * something is missing. Nothing is stored here: the caller checks the sign-in first (`saveMailSettings`).
 */
export function draftMailSettings(input: MailSettingsInput, current: MailSettings | null, by?: { name?: string }): { settings: MailSettings; password: string } {
  const provider: MailProvider = input.provider === "smtp" ? "smtp" : "gmail";
  const host = provider === "gmail" ? GMAIL_HOST : (input.host ?? "").trim().toLowerCase();
  const port = provider === "gmail" ? GMAIL_PORT : Math.trunc(input.port ?? 0);
  const user = input.user.trim();
  if (!user) throw new Error("Give the mailbox that sends the messages.");
  if (!host) throw new Error("Give the name of the mail server.");
  if (!(port > 0 && port < 65536)) throw new Error("The port is a number, usually 465 or 587.");
  const sameAccount = current && current.host === host && current.user.toLowerCase() === user.toLowerCase();
  const typed = normalisePassword(provider, input.password ?? "");
  const password = typed || (sameAccount ? mailPassword(current) ?? "" : "");
  if (!password) throw new Error(provider === "gmail" ? "Enter the app password of the mailbox (16 letters)." : "Enter the password of the mailbox.");
  if (provider === "gmail" && typed && !/^[a-z]{16}$/i.test(typed)) throw new Error("A Google app password is 16 letters. The normal password of the mailbox does not work here: create an app password under Google Account, Security, 2-Step Verification, App passwords.");
  const text = (v: string | undefined, max: number) => (v ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max) || undefined;
  return {
    password,
    settings: {
      provider, host, port, user, password: sealText(password, PURPOSE),
      fromName: text(input.fromName, 120), fromAddress: text(input.fromAddress, 254), replyTo: text(input.replyTo, 254), bcc: text(input.bcc, 600),
      updatedAt: new Date().toISOString(), updatedByName: by?.name, lastTest: sameAccount ? current.lastTest : undefined,
    },
  };
}

export async function storeMailSettings(settings: MailSettings): Promise<void> {
  await db.upsert("settings", { id: MAIL_SETTINGS_KEY, value: settings, updatedAt: settings.updatedAt });
}

export async function noteMailTest(result: NonNullable<MailSettings["lastTest"]>): Promise<void> {
  const current = await loadMailSettings();
  if (current) await storeMailSettings({ ...current, lastTest: result });
}

/** Disconnects the mailbox: the stored password goes with it. */
export async function removeMailSettings(): Promise<void> {
  await db.remove("settings", MAIL_SETTINGS_KEY);
}
