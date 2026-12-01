"use client";
import { useActionState, useState } from "react";
import type { NewKeyState } from "./actions";

/**
 * Creates an API key and shows it once. The key lives in this component's state only: it is not in the address bar,
 * not stored by the browser, and gone when the page is left. The component stays mounted while the list of keys
 * below refreshes, so the key does not vanish before it is copied.
 */
export function NewKeyForm({ action, scopes }: { action: (prev: NewKeyState, fd: FormData) => Promise<NewKeyState>; scopes: Array<{ value: string; label: string; hint?: string }> }) {
  const [state, submit, pending] = useActionState(action, {});
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3">
      <form action={submit} className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
        <label className="block"><span className="label">Name of the key</span><input name="label" required maxLength={60} className="input" placeholder="Grok bot" /></label>
        <button type="submit" className="btn-primary" disabled={pending}>{pending ? "Creating…" : "Create key"}</button>
        <fieldset className="space-y-2 text-sm md:col-span-2">
          <legend className="label">What this key may do</legend>
          {scopes.map((x) => (
            <label key={x.value} className="flex items-start gap-2">
              <input type="checkbox" name="scope" value={x.value} defaultChecked={x.value === "send"} className="checkbox mt-0.5" />
              <span>{x.label}{x.hint && <span className="block text-xs text-ink-500">{x.hint}</span>}</span>
            </label>
          ))}
          <label className="flex items-start gap-2 border-t border-slate-100 pt-2">
            <input type="checkbox" name="anyRecipient" className="checkbox mt-0.5" />
            <span>When sending: may choose the recipient, add CC and write its own message<span className="block text-xs text-ink-500">Left unticked, the key sends ILA's standard message to the email address on record for that customer, and nothing else. Keep it unticked for an assistant that reads the records: what it reads can then never leave in an email it wrote.</span></span>
          </label>
        </fieldset>
      </form>
      {state.error && <p className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800" data-testid="form-error">{state.error}</p>}
      {state.key && (
        <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm" data-testid="new-key">
          <p className="font-medium text-amber-900">Key “{state.label}” created. Copy it now: it is shown only this once.</p>
          <p className="flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-white px-2 py-1 font-mono text-xs" data-testid="new-key-value">{state.key}</code>
            <button type="button" className="btn-secondary !px-2 !py-1 text-xs" onClick={async () => { await navigator.clipboard.writeText(state.key!); setCopied(true); }}>{copied ? "Copied" : "Copy"}</button>
          </p>
          <p className="text-xs text-amber-900">Give it to the bot as its secret, never in a chat or an email. It may: {(state.scopes ?? []).join(", ")}{state.scopes?.includes("send") ? (state.anyRecipient ? ", to any address with its own message" : ", to the customer's address on record only") : ""}. If it is lost or exposed, revoke it below and create another.</p>
        </div>
      )}
    </div>
  );
}
