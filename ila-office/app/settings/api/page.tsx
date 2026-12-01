import { headers } from "next/headers";
import { requirePermission } from "@/lib/auth";
import { BOT_SCOPES, BOT_SCOPE_LABELS, SEND_LIMIT_PER_HOUR, WRITE_LIMIT_PER_HOUR, listApiKeys, viewOfKey } from "@/lib/api-keys";
import { emailStatus } from "@/lib/email";
import { fmtDateTime } from "@/lib/dates";
import { Page, Card, CardTable, Cols, Dash, Badge, Notice } from "@/components/ui";
import { ConfirmForm } from "@/components/client";
import { createApiKeyAction, revokeApiKeyAction } from "./actions";
import { NewKeyForm } from "./NewKeyForm";

export const dynamic = "force-dynamic";

/**
 * Settings → API access (administrators): keys for programs that act for the team, such as an assistant built on
 * xAI's API (lib/api-keys.ts), each with the permissions ticked at its creation and the tools they open
 * (lib/bot-tools.ts).
 */
export default async function ApiAccess() {
  await requirePermission("admin");
  const [keys, mail, h] = await Promise.all([listApiKeys(), emailStatus(), headers()]);
  const origin = `${h.get("x-forwarded-proto") ?? "https"}://${h.get("x-forwarded-host") ?? h.get("host") ?? "office.ilaglobalconsulting.com"}`;
  const views = keys.map((k) => viewOfKey(k));
  return (
    <Page title="API access" subtitle="Keys for a bot or an automation that works for the team: sending documents, reading the records, reconciling, bookkeeping.">
      {!mail.configured && <div className="mb-4"><Notice>No mailbox is connected yet, so a key cannot send anything. Connect one under Settings, Email first.</Notice></div>}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-4">
          <Card title="New key"><NewKeyForm action={createApiKeyAction} scopes={BOT_SCOPES.map((x) => ({ value: x, label: BOT_SCOPE_LABELS[x], hint: x === "admin" ? "Never reaches users and sign-in, API keys, the mailbox connection or imports: those stay with people. It removes only what nothing depends on: never a client on a document, books with entries, or a bank account that was used." : undefined }))} /></Card>
          <Card title={`Keys (${views.filter((k) => !k.revokedAt).length} active)`}>
            {views.length === 0 ? <p className="text-sm text-ink-500">No key yet.</p> : (
              <CardTable>
                <table className="table table-data min-w-[610px]" data-testid="api-keys">
                  <Cols widths={[undefined, 124, 124, 78, 112]} />
                  <thead><tr><th>Key</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
                  <tbody>{views.map((k) => (
                    <tr key={k.id} className={k.revokedAt ? "row-muted" : ""}>
                      <td><span className="cell font-medium" title={k.label}>{k.label}</span><span className="block whitespace-normal text-xs text-ink-500" title={k.scopes.map((x) => BOT_SCOPE_LABELS[x]).join("\n")}>ends in …{k.hint} · {(k.scopes.includes("admin") ? ["admin"] : k.scopes).join(", ")}{k.scopes.includes("send") ? (k.anyRecipient ? " · any address" : " · address on record only") : ""}</span></td>
                      <td className="text-xs">{fmtDateTime(k.createdAt)}<span className="cell-sub">{k.createdByName ?? ""}</span></td>
                      <td className="text-xs">{k.lastUsedAt ? fmtDateTime(k.lastUsedAt) : <Dash />}<span className="cell-sub">{[k.sentLastHour ? `${k.sentLastHour} sent` : "", k.changedLastHour ? `${k.changedLastHour} changes` : ""].filter(Boolean).join(", ")}{k.sentLastHour || k.changedLastHour ? " in the last hour" : ""}</span></td>
                      <td>{k.revokedAt ? <Badge>revoked</Badge> : <Badge tone="green">active</Badge>}</td>
                      <td className="text-right text-xs">{!k.revokedAt && <a href={`/settings/api/guide?key=${k.id}`} className="mr-3 underline">Guide</a>}{!k.revokedAt && <ConfirmForm action={revokeApiKeyAction.bind(null, k.id)} message={`Revoke the key "${k.label}"? Whatever uses it stops working at once.`}><button type="submit" className="text-red-600 underline">Revoke</button></ConfirmForm>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </CardTable>
            )}
          </Card>
        </div>
        <div className="min-w-0 space-y-4">
          <Card title="What a key can do">
            <ul className="list-disc space-y-1 pl-5 text-sm">{BOT_SCOPES.map((x) => <li key={x}>{BOT_SCOPE_LABELS[x]}.</li>)}</ul>
            <p className="mt-3 text-xs text-ink-500">
              A key does only what was ticked when it was created. Whatever its permissions, it never reaches users and their sign-in, API keys, the mailbox connection or imports, it deletes nothing that has history, and it cannot read passwords or other secrets.
              Limits per key and per hour: {SEND_LIMIT_PER_HOUR} documents sent, {WRITE_LIMIT_PER_HOUR} changes. Everything a key does is in the audit trail under its name{mail.configured ? `; documents go out from ${mail.from}` : ""}.
            </p>
          </Card>
          <Card title="Guide for the bot">
            <p className="text-sm">The working guide tells the assistant how to use ILA Office: the rules it must follow, the steps of each job, what it must leave to people, and its tools. Give it to the bot as its instructions (its system prompt).</p>
            <p className="mt-3"><a href="/settings/api/guide" className="btn-secondary" data-testid="guide-download">Download the guide</a></p>
            <p className="mt-3 text-xs text-ink-500">This one is for a key that works like an administrator and sends to the address on record. For another key, use “Guide” on its line below: the guide then covers only what that key may do. It always lists the tools as they are today, so download it again after an update. The bot can also read its own copy at <span className="break-all font-mono">{origin}/api/bot/guide</span> or with the tool read_guide.</p>
          </Card>
          <Card title="For whoever sets up the bot (xAI / Grok)">
            <p className="text-sm">Every call carries the header <code className="font-mono text-xs">Authorization: Bearer &lt;key&gt;</code>. Two ways to connect, the same tools either way:</p>
            <p className="mt-3 text-sm font-medium">1. As a remote MCP server</p>
            <p className="mt-1 break-all font-mono text-xs">{origin}/api/bot/mcp</p>
            <p className="mt-1 text-xs text-ink-500">Add it to the request's tools as an entry of type “mcp” with this address as its server URL and the key as its authorization. The bot then finds and calls the tools by itself. See “Remote MCP Tools” in xAI's documentation for the exact field names.</p>
            <p className="mt-3 text-sm font-medium">2. As function calling</p>
            <ul className="mt-1 space-y-1 break-all font-mono text-xs">
              <li>GET {origin}/api/bot/tools</li>
              <li>POST {origin}/api/bot/tools/&lt;name&gt;</li>
            </ul>
            <p className="mt-1 text-xs text-ink-500">The first returns the tool definitions this key may use, ready to pass as the request's tools. When the model asks for a tool, post its arguments as JSON to the second and give the model what comes back.</p>
          </Card>
        </div>
      </div>
    </Page>
  );
}
