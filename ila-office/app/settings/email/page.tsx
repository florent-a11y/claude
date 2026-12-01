import { requirePermission } from "@/lib/auth";
import { emailStatus } from "@/lib/email";
import { GMAIL_HOST, loadMailSettings, viewOf } from "@/lib/email-settings";
import { fmtDateTime } from "@/lib/dates";
import { Page, Card, Field, Notice, Badge } from "@/components/ui";
import { SubmitButton, ConfirmForm } from "@/components/client";
import { disconnectMailAction, saveMailSettingsAction, sendTestMailAction } from "./actions";
import { ServerFields } from "./ServerFields";

export const dynamic = "force-dynamic";

/**
 * Settings → Email (administrators): the mailbox invoices and payment receipts are sent from. The password typed
 * here goes to the server once, is tried against the mail server, and is stored encrypted; it is never sent back
 * to a browser.
 */
export default async function EmailSettings({ searchParams }: { searchParams: Promise<{ ok?: string; error?: string }> }) {
  const me = await requirePermission("admin");
  const sp = await searchParams;
  const s = viewOf(await loadMailSettings());
  const status = await emailStatus();
  return (
    <Page title="Email" subtitle="The mailbox invoices and payment receipts are sent from.">
      {sp.error ? <div className="mb-4" data-testid="form-error"><Notice tone="red">{sp.error}</Notice></div> : sp.ok ? <div className="mb-4"><Notice tone="green">{sp.ok}</Notice></div> : null}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-4">
          <Card title={s ? "Connected mailbox" : "Connect a mailbox"}>
            {s ? (
              <p className="mb-4 text-sm" data-testid="mail-status">
                <Badge tone="green">connected</Badge> <span className="font-medium">{s.fromAddress || s.user}</span>
                <span className="text-ink-500"> through {s.provider === "gmail" ? "Google Workspace / Gmail" : s.host} · since {fmtDateTime(s.updatedAt)}{s.updatedByName ? ` by ${s.updatedByName}` : ""}</span>
              </p>
            ) : (
              <p className="mb-4 text-sm text-ink-500" data-testid="mail-status">
                {status.via === "resend" ? `No mailbox is connected: messages go out through the Resend service as ${status.from}. Connect the team's own mailbox to send from it instead.` : "No mailbox is connected: the application cannot send invoices or receipts itself yet."}
              </p>
            )}
            <form action={saveMailSettingsAction} className="space-y-3" autoComplete="off">
              <ServerFields provider={s?.provider ?? "gmail"} host={s?.provider === "smtp" ? s.host : ""} port={s?.provider === "smtp" ? s.port : 465} />
              <div className="grid gap-3 md:grid-cols-2">
                <Field label="Mailbox (signs in and sends)" hint="A Workspace mailbox the team can read, e.g. the accounting address."><input name="user" type="email" required defaultValue={s?.user ?? ""} className="input" placeholder="accounting@yourcompany.com" autoComplete="off" /></Field>
                <Field label={s ? "App password (leave empty to keep the current one)" : "App password"} hint="16 letters from Google, not the mailbox's normal password. Stored encrypted, never shown again."><input name="password" type="password" required={!s} className="input" placeholder={s ? "••••  ••••  ••••  ••••" : "xxxx xxxx xxxx xxxx"} autoComplete="new-password" /></Field>
                <Field label="Sender name" hint="What the client sees next to the address."><input name="fromName" defaultValue={s?.fromName ?? ""} className="input" placeholder="PT ILA Global Consulting" maxLength={120} /></Field>
                <Field label="Sender address (optional)" hint="Only for an alias set up as “Send mail as” on that mailbox. Empty: the mailbox itself."><input name="fromAddress" type="email" defaultValue={s?.fromAddress ?? ""} className="input" /></Field>
                <Field label="Replies go to (optional)" hint="Empty: the sender."><input name="replyTo" type="email" defaultValue={s?.replyTo ?? ""} className="input" /></Field>
                <Field label="Copy every message to (optional)" hint="Hidden copy (BCC), e.g. a shared archive mailbox. Several addresses separated by commas."><input name="bcc" defaultValue={s?.bcc ?? ""} className="input" /></Field>
              </div>
              <SubmitButton pendingText="Checking with the mail server…">{s ? "Save and check the connection" : "Connect the mailbox"}</SubmitButton>
            </form>
          </Card>
          {s && (
            <Card title="Test and disconnect">
              <div className="flex flex-wrap items-center gap-3">
                <form action={sendTestMailAction}><SubmitButton className="btn-secondary" pendingText="Sending…">Send a test message to {me.email}</SubmitButton></form>
                <ConfirmForm action={disconnectMailAction} message="Disconnect the mailbox? Invoices and receipts can no longer be sent from the application until one is connected again."><button type="submit" className="btn-ghost !text-red-700 hover:!bg-red-50">Disconnect</button></ConfirmForm>
              </div>
              {s.lastTest && <p className="mt-3 text-xs text-ink-500" data-testid="last-test">Last test {fmtDateTime(s.lastTest.at)}: {s.lastTest.ok ? `sent to ${s.lastTest.to}` : `failed. ${s.lastTest.message ?? ""}`}</p>}
            </Card>
          )}
        </div>
        <div className="min-w-0 space-y-4">
          <Card title="Google Workspace: how to get the app password">
            <ol className="list-decimal space-y-2 pl-5 text-sm">
              <li>Sign in to Google as the mailbox that will send (the accounting address), and open <span className="font-medium">myaccount.google.com</span>.</li>
              <li>Under <span className="font-medium">Security</span>, turn on <span className="font-medium">2-Step Verification</span> if it is not on yet.</li>
              <li>Open <span className="font-medium">App passwords</span> (search for it at the top of the Google Account page), name it “ILA Office” and create it.</li>
              <li>Google shows 16 letters once. Type them in the App password box here and press Connect.</li>
            </ol>
            <p className="mt-3 text-xs text-ink-500">
              The app password only works for mail of that one mailbox and can be deleted in the Google Account at any time, which cuts the connection. If Google does not offer App passwords, the Workspace administrator has to allow 2-Step Verification for users in the Admin console first.
              Messages are sent through {GMAIL_HOST}, appear in the Sent folder of the mailbox, and count towards Google's daily sending limit (2,000 for Workspace).
            </p>
          </Card>
          <Card title="What is sent from here">
            <ul className="list-disc space-y-1 pl-5 text-sm">
              <li>Invoices, from “Send to client” on an invoice, with the PDF attached.</li>
              <li>Payment receipts, from “Send receipt to client”, with the PDF attached.</li>
            </ul>
            <p className="mt-3 text-xs text-ink-500">Every send is noted on the document and on the client's timeline with the recipient.</p>
          </Card>
        </div>
      </div>
    </Page>
  );
}
