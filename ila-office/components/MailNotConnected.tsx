import Link from "next/link";
import { Notice } from "@/components/ui";

/** Shown in place of "Send" while no mailbox is connected: where to connect one, and how to send by hand meanwhile. */
export function MailNotConnected({ mailto, pdfHref }: { mailto: string; pdfHref: string }) {
  return (
    <div className="mb-3">
      <Notice tone="amber">
        No mailbox is connected yet, so the application cannot send this itself. An administrator connects the team's Google Workspace mailbox under{" "}
        <Link className="font-medium underline" href="/settings/email">Settings, Email</Link>. Until then, use{" "}
        <a className="underline" href={mailto}>Open in Mail</a> to get the message prefilled, and attach the <a className="underline" href={pdfHref} target="_blank" rel="noopener">PDF</a>.
      </Notice>
    </div>
  );
}
