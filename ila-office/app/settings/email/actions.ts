"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requirePermission } from "@/lib/auth";
import { explainMailError, isEmailAddress, sendEmail, smtpTransport, splitAddresses } from "@/lib/email";
import { draftMailSettings, loadMailSettings, noteMailTest, removeMailSettings, storeMailSettings, type MailProvider } from "@/lib/email-settings";
import { num, str } from "@/lib/util";

const back = (kind: "ok" | "error", message: string): never => redirect(`/settings/email?${kind}=${encodeURIComponent(message)}`);

/**
 * Connects (or changes) the mailbox the application sends from. The sign-in is tried against the mail server before
 * anything is stored: a wrong password never replaces a working connection.
 */
export async function saveMailSettingsAction(fd: FormData) {
  const user = await requirePermission("admin");
  let message: string;
  try {
    const provider: MailProvider = str(fd, "provider") === "smtp" ? "smtp" : "gmail";
    const input = {
      provider, host: str(fd, "host"), port: num(fd, "port", 465), user: str(fd, "user") ?? "", password: str(fd, "password"),
      fromName: str(fd, "fromName"), fromAddress: str(fd, "fromAddress"), replyTo: str(fd, "replyTo"), bcc: str(fd, "bcc"),
    };
    for (const [label, value] of [["Mailbox", input.user], ["Sender address", input.fromAddress], ["Reply-to", input.replyTo]] as const) {
      if (value && !isEmailAddress(value.trim())) throw new Error(`${label}: "${value}" is not an email address.`);
    }
    for (const a of splitAddresses(input.bcc)) if (!isEmailAddress(a)) throw new Error(`Copy address: "${a}" is not an email address.`);
    const { settings, password } = draftMailSettings(input, await loadMailSettings(), { name: user.name });
    try { await smtpTransport(settings, password).verify(); } catch (e) { throw new Error(explainMailError(e, settings)); }
    await storeMailSettings(settings);
    message = `Connected: invoices and receipts are now sent from ${settings.fromAddress || settings.user}. Send yourself a test message to see how it arrives.`;
  } catch (e) {
    return back("error", e instanceof Error ? e.message : String(e));
  }
  revalidatePath("/settings/email");
  back("ok", message);
}

/** Sends a short message to the signed-in administrator through the connected mailbox, and notes how it went. */
export async function sendTestMailAction() {
  const user = await requirePermission("admin");
  const at = new Date().toISOString();
  let message: string;
  try {
    const sent = await sendEmail({
      to: [user.email], bcc: [], subject: "Test message from ILA Office",
      text: `Hello ${user.name},\n\nThis is a test message from ILA Office. Invoices and payment receipts will be sent from this mailbox in the same way, with the PDF attached.\n\nIf you received it, the connection works.`,
    });
    await noteMailTest({ at, ok: true, to: user.email });
    message = `Test message sent to ${user.email} from ${sent.from}. Check the inbox, and the spam folder the first time.`;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    await noteMailTest({ at, ok: false, to: user.email, message: why.slice(0, 300) }).catch(() => undefined);
    return back("error", why);
  }
  revalidatePath("/settings/email");
  back("ok", message);
}

export async function disconnectMailAction() {
  await requirePermission("admin");
  await removeMailSettings();
  revalidatePath("/settings/email");
  back("ok", "The mailbox is disconnected and its password removed from this application. To withdraw the access on Google's side as well, delete the app password in the Google Account of the mailbox.");
}
