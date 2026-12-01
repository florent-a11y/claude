import { headers } from "next/headers";
import { requirePermission } from "@/lib/auth";
import { SEND_LIMIT_PER_HOUR, listApiKeys, viewOfKey } from "@/lib/api-keys";
import { emailStatus } from "@/lib/email";
import { fmtDateTime } from "@/lib/dates";
import { Page, Card, CardTable, Cols, Dash, Badge, Notice } from "@/components/ui";
import { ConfirmForm } from "@/components/client";
import { createApiKeyAction, revokeApiKeyAction } from "./actions";
import { NewKeyForm } from "./NewKeyForm";

export const dynamic = "force-dynamic";

/**
 * Settings → API access (administrators): keys for programs that act for the team, today a bot that sends invoices
 * and payment receipts (lib/api-keys.ts, lib/bot-api.ts).
 */
export default async function ApiAccess() {
  await requirePermission("admin");
  const [keys, mail, h] = await Promise.all([listApiKeys(), emailStatus(), headers()]);
  const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("x-forwarded-host") ?? h.get("host") ?? "office.ilaglobalconsulting.com"}`;
  const views = keys.map((k) => viewOfKey(k));
  return (
    <Page title="API access" subtitle="Keys for a bot or an automation that sends invoices and payment receipts for the team.">
      {!mail.configured && <div className="mb-4"><Notice>No mailbox is connected yet, so a key cannot send anything. Connect one under Settings, Email first.</Notice></div>}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-4">
          <Card title="New key"><NewKeyForm action={createApiKeyAction} /></Card>
          <Card title={`Keys (${views.filter((k) => !k.revokedAt).length} active)`}>
            {views.length === 0 ? <p className="text-sm text-ink-500">No key yet.</p> : (
              <CardTable>
                <table className="table table-data min-w-[680px]" data-testid="api-keys">
                  <Cols widths={[undefined, 150, 150, 110, 90]} />
                  <thead><tr><th>Key</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
                  <tbody>{views.map((k) => (
                    <tr key={k.id} className={k.revokedAt ? "row-muted" : ""}>
                      <td><span className="cell font-medium" title={k.label}>{k.label}</span><span className="cell-sub">ends in …{k.hint} · {k.anyRecipient ? "any address" : "address on record only"}</span></td>
                      <td className="text-xs">{fmtDateTime(k.createdAt)}<span className="cell-sub">{k.createdByName ?? ""}</span></td>
                      <td className="text-xs">{k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : <Dash />}<span className="cell-sub">{k.sentLastHour ? `${k.sentLastHour} sent in the last hour` : ""}</span></td>
                      <td>{k.revokedAt ? <Badge>revoked</Badge> : <Badge tone="green">active</Badge>}</td>
                      <td className="text-right text-xs">{!k.revokedAt && <ConfirmForm action={revokeApiKeyAction.bind(null, k.id)} message={`Revoke the key "${k.label}"? Whatever uses it stops working at once.`}><button type="submit" className="text-red-600 underline">Revoke</button></ConfirmForm>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </CardTable>
            )}
          </Card>
        </div>
        <div className="min-w-0 space-y-4">
          <Card title="What a key can do">
            <ul className="list-disc space-y-1 pl-5 text-sm">
              <li>Find invoices and the payments received on them.</li>
              <li>Email an invoice or a payment receipt to the client, with the PDF attached, from the connected mailbox{mail.configured ? ` (${mail.from})` : ""}.</li>
            </ul>
            <p className="mt-3 text-xs text-ink-500">Nothing else: a key cannot sign in, read the books, create, change or post anything, and a draft or void invoice is never sent. At most {SEND_LIMIT_PER_HOUR} documents per key and per hour. Every send is noted on the document, on the client's timeline and in the audit trail under the key's name.</p>
          </Card>
          <Card title="For whoever sets up the bot">
            <p className="text-sm">Every call carries the header <code className="font-mono text-xs">Authorization: Bearer &lt;key&gt;</code>.</p>
            <ul className="mt-2 space-y-1 font-mono text-xs">
              <li>GET {origin}/api/bot/invoices?search=</li>
              <li>POST {origin}/api/bot/invoices/send</li>
              <li>GET {origin}/api/bot/receipts?invoice=</li>
              <li>POST {origin}/api/bot/receipts/send</li>
              <li>GET {origin}/api/bot/openapi.json</li>
            </ul>
            <p className="mt-3 text-xs text-ink-500">The last one returns the full description of these calls (OpenAPI), which most assistants accept as their tool definition. To send, the body is JSON: <code className="font-mono">{`{"invoice":"INV-2026-0007"}`}</code> or <code className="font-mono">{`{"receipt":"RCP-2026-0003"}`}</code>.</p>
          </Card>
        </div>
      </div>
    </Page>
  );
}
