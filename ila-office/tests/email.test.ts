import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { openText, sealText } from "../lib/secret-box";
import { fakeSmtp } from "./helpers/fake-smtp";

/**
 * Outgoing email through the connected mailbox (lib/email.ts, lib/email-settings.ts, lib/secret-box.ts), end to end
 * against a mail server that runs inside the test (tests/helpers/fake-smtp.ts): nothing leaves this machine and no
 * real mailbox is involved. Synthetic data only. lib/db.ts reads ILA_DATA_DIR when it is first loaded, so the temp
 * directory is set before any store module is imported (they are imported in `before`; lib/secret-box.ts reaches no
 * store), and the Supabase, Resend and key variables are set here so a developer's environment is never used.
 */

const DIR = mkdtempSync(path.join(os.tmpdir(), "ila-email-"));
process.env.ILA_DATA_DIR = DIR;
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;
delete process.env.EMAIL_BCC;
delete process.env.EMAIL_REPLY_TO;
process.env.TWO_FACTOR_KEY = "test-key-for-sealing-only-0001";
process.env.SESSION_SECRET = "test-session-secret-only-0001";

const PASSWORD = "abcdabcdabcdabcd";
let db: typeof import("../lib/db").db;
let E: typeof import("../lib/email");
let S: typeof import("../lib/email-settings");
let smtp: Awaited<ReturnType<typeof fakeSmtp>>;

before(async () => {
  ({ db } = await import("../lib/db"));
  E = await import("../lib/email");
  S = await import("../lib/email-settings");
  smtp = await fakeSmtp(PASSWORD);
});
after(async () => { await smtp.close(); rmSync(DIR, { recursive: true, force: true }); });

const header = (data: string, name: string) => new RegExp(`^${name}: (.*(?:\\r\\n[ \\t].*)*)`, "mi").exec(data)?.[1]?.replace(/\r\n[ \t]/g, " ");

test("a secret is sealed for one purpose and opens only for it", () => {
  const sealed = sealText(PASSWORD, "mail-password");
  assert.ok(!sealed.includes(PASSWORD));
  assert.equal(openText(sealed, "mail-password"), PASSWORD);
  assert.equal(openText(sealed, "another-purpose"), null);
  assert.equal(openText(sealed.slice(0, -2) + "xx", "mail-password"), null, "an altered value does not open");
  assert.equal(openText("not sealed", "mail-password"), null);
  assert.notEqual(sealText(PASSWORD, "mail-password"), sealed, "never the same text twice");
  // Sealed before TWO_FACTOR_KEY existed (under the session secret): still opens.
  assert.equal(openText(sealText(PASSWORD, "mail-password", process.env.SESSION_SECRET!), "mail-password"), PASSWORD);
  assert.equal(openText(sealText(PASSWORD, "mail-password", "some-other-installation-key"), "mail-password"), null);
});

test("an address is one plain address, whatever is typed or sent", () => {
  for (const ok of ["finance@pelanggan.test", "first.last+tag@sub.example.co.id", "a_b-c@x1.io"]) assert.equal(E.isEmailAddress(ok), true, ok);
  for (const bad of ["", "no-at-sign", "a@b", "Budi <budi@contoh.test>", "a@contoh.test, b@contoh.test", "a@contoh.test\r\nBcc: x@evil.test", "a(comment)@contoh.test", '"a b"@contoh.test', "a@contoh.test;b@contoh.test", "a @contoh.test", "a@-contoh.test", `${"x".repeat(250)}@contoh.test`]) assert.equal(E.isEmailAddress(bad), false, bad);
  assert.deepEqual(E.cleanAddresses([" a@contoh.test ", "", "a@contoh.test", "b@contoh.test"], "To"), ["a@contoh.test", "b@contoh.test"]);
  assert.throws(() => E.cleanAddresses(["Budi <budi@contoh.test>"], "CC"), /CC: .* is not an email address/);
  assert.deepEqual(E.splitAddresses("a@contoh.test, b@contoh.test;c@contoh.test\n d@contoh.test"), ["a@contoh.test", "b@contoh.test", "c@contoh.test", "d@contoh.test"]);
  assert.deepEqual(E.splitAddresses(undefined), []);
});

test("the settings of a Google mailbox: fixed server, app password without its spaces, never the clear password in what is stored", () => {
  const { settings, password } = S.draftMailSettings({ provider: "gmail", host: "ignored.example", port: 25, user: " accounting@contoh.test ", password: "abcd abcd abcd abcd", fromName: "PT Contoh\r\nJasa", bcc: "arsip@contoh.test" }, null, { name: "Admin" });
  assert.deepEqual([settings.provider, settings.host, settings.port, settings.user, settings.fromName, settings.bcc, settings.updatedByName], ["gmail", "smtp.gmail.com", 465, "accounting@contoh.test", "PT Contoh Jasa", "arsip@contoh.test", "Admin"]);
  assert.equal(password, PASSWORD);
  assert.ok(!JSON.stringify(settings).includes(PASSWORD), "only the sealed form is kept");
  assert.equal(S.mailPassword(settings), PASSWORD);
  assert.equal("password" in (S.viewOf(settings) as object), false, "pages get no password at all");
  assert.throws(() => S.draftMailSettings({ provider: "gmail", user: "accounting@contoh.test", password: "my normal password 1" }, null), /16 letters/);
  assert.throws(() => S.draftMailSettings({ provider: "gmail", user: "accounting@contoh.test" }, null), /app password/i);
  assert.throws(() => S.draftMailSettings({ provider: "gmail", user: " ", password: PASSWORD }, null), /mailbox/i);
  assert.throws(() => S.draftMailSettings({ provider: "smtp", user: "a@contoh.test", password: "x", host: "", port: 465 }, null), /mail server/i);
  assert.throws(() => S.draftMailSettings({ provider: "smtp", user: "a@contoh.test", password: "x", host: "smtp.contoh.test", port: 0 }, null), /port/i);
  // Saving again without typing the password keeps it, for the same mailbox only.
  const again = S.draftMailSettings({ provider: "gmail", user: "ACCOUNTING@contoh.test", fromName: "PT Contoh" }, settings);
  assert.equal(again.password, PASSWORD);
  assert.throws(() => S.draftMailSettings({ provider: "gmail", user: "other@contoh.test" }, settings), /app password/i, "another mailbox needs its own password");
});

test("nothing is sent while no mailbox is connected", async () => {
  assert.deepEqual(await E.emailStatus(), { configured: false, via: null, from: "" });
  await assert.rejects(E.sendEmail({ to: ["finance@pelanggan.test"], subject: "x", text: "y" }), /not connected.*Settings, Email/i);
  process.env.RESEND_API_KEY = "re_test_only"; process.env.EMAIL_FROM = "billing@contoh.test";
  try { assert.deepEqual(await E.emailStatus(), { configured: true, via: "resend", from: "billing@contoh.test" }, "the earlier service still counts when it is set up"); }
  finally { delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM; }
});

test("a message goes out through the connected mailbox: sender, recipients, copy address, reply-to and attachment", async () => {
  const { settings } = S.draftMailSettings({ provider: "smtp", host: "127.0.0.1", port: smtp.port, user: "accounting@contoh.test", password: PASSWORD, fromName: "PT Contoh Jasa", replyTo: "finance@contoh.test", bcc: "arsip@contoh.test, finance@pelanggan.test" }, null);
  await S.storeMailSettings(settings);
  assert.deepEqual(await E.emailStatus(), { configured: true, via: "smtp", from: "accounting@contoh.test" });
  const stored = JSON.stringify((await db.get("settings", S.MAIL_SETTINGS_KEY))?.value);
  assert.ok(!stored.includes(PASSWORD), "the database holds the sealed password only");

  const sent = await E.sendEmail({
    to: [" finance@pelanggan.test "], cc: ["direktur@pelanggan.test"], subject: "Invoice INV-2026-0007\r\nBcc: x@evil.test", text: "Dear Budi,\n\nPlease find attached invoice INV-2026-0007.",
    attachments: [{ filename: "INV-2026-0007.pdf", content: Buffer.from("%PDF-1.4 synthetic invoice"), contentType: "application/pdf" }],
  });
  assert.deepEqual([sent.via, sent.from], ["smtp", "accounting@contoh.test"]);
  assert.equal(smtp.messages.length, 1);
  const m = smtp.messages[0];
  assert.deepEqual(smtp.logins.at(-1), "accounting@contoh.test");
  assert.equal(m.from, "accounting@contoh.test");
  assert.deepEqual([...m.to].sort(), ["arsip@contoh.test", "direktur@pelanggan.test", "finance@pelanggan.test"], "the copy address is added once, never twice to someone already addressed");
  assert.match(header(m.data, "From") ?? "", /PT Contoh Jasa.*<accounting@contoh\.test>/);
  assert.equal(header(m.data, "To"), "finance@pelanggan.test");
  assert.equal(header(m.data, "Cc"), "direktur@pelanggan.test");
  assert.equal(header(m.data, "Reply-To"), "finance@contoh.test");
  assert.equal(header(m.data, "Bcc"), undefined, "a hidden copy is not written in the message");
  assert.equal(header(m.data, "Subject"), "Invoice INV-2026-0007 Bcc: x@evil.test", "a line break in a subject cannot start a header");
  assert.match(m.data, /Content-Type: application\/pdf; name="?INV-2026-0007\.pdf/);
  assert.ok(m.data.includes(Buffer.from("%PDF-1.4 synthetic invoice").toString("base64")));
  assert.match(m.data, /Please find attached invoice INV-2026-0007/);
  assert.match(m.data, /text\/html/);
});

test("a recipient that is not one plain address is refused before anything is sent", async () => {
  const before = smtp.messages.length;
  await assert.rejects(E.sendEmail({ to: ["Budi <budi@pelanggan.test>, x@evil.test"], subject: "x", text: "y" }), /To: .* is not an email address/);
  await assert.rejects(E.sendEmail({ to: ["finance@pelanggan.test"], cc: ["a@pelanggan.test\nBcc: x@evil.test"], subject: "x", text: "y" }), /CC: .* is not an email address/);
  await assert.rejects(E.sendEmail({ to: [" "], subject: "x", text: "y" }), /recipient email address is required/);
  await assert.rejects(E.sendEmail({ to: ["finance@pelanggan.test"], subject: " \r\n ", text: "y" }), /subject/);
  assert.equal(smtp.messages.length, before);
  // An explicit empty copy list sends no hidden copy (the test message of the settings page).
  await E.sendEmail({ to: ["admin@contoh.test"], bcc: [], subject: "Test", text: "Hello" });
  assert.deepEqual(smtp.messages.at(-1)!.to, ["admin@contoh.test"]);
});

test("a refused sign-in is explained, and a lost key says to connect again", async () => {
  const current = (await S.loadMailSettings())!;
  await S.storeMailSettings(S.draftMailSettings({ provider: "smtp", host: "127.0.0.1", port: smtp.port, user: "accounting@contoh.test", password: "wrong-password" }, null).settings);
  await assert.rejects(E.sendEmail({ to: ["finance@pelanggan.test"], subject: "x", text: "y" }), /refused the user name or the password of accounting@contoh\.test/);
  assert.match(E.explainMailError({ code: "EAUTH", responseCode: 535 }, { provider: "gmail", host: "smtp.gmail.com", user: "accounting@contoh.test" }), /Google refused the sign-in for accounting@contoh\.test\. Use an app password/);
  assert.match(E.explainMailError({ code: "ETIMEDOUT" }, { provider: "smtp", host: "smtp.contoh.test", user: "a@contoh.test" }), /smtp\.contoh\.test could not be reached/);
  // Sealed under a key this installation no longer has.
  await S.storeMailSettings({ ...current, password: sealText(PASSWORD, "mail-password", "a-key-that-is-gone-000000") });
  await assert.rejects(E.sendEmail({ to: ["finance@pelanggan.test"], subject: "x", text: "y" }), /can no longer be read.*Connect the mailbox again/);
  await S.storeMailSettings(current);
  await S.noteMailTest({ at: "2026-12-01T00:00:00.000Z", ok: true, to: "admin@contoh.test" });
  assert.deepEqual((await S.loadMailSettings())!.lastTest, { at: "2026-12-01T00:00:00.000Z", ok: true, to: "admin@contoh.test" });
  await S.removeMailSettings();
  assert.equal(await S.loadMailSettings(), null);
  assert.equal((await E.emailStatus()).configured, false);
});
