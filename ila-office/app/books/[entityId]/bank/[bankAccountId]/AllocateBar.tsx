"use client";
import { useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";

export const ALLOCATE_FORM = "allocate-suggested";

function Submit({ ticked }: { ticked: number }) {
  const { pending } = useFormStatus();
  return <button type="submit" className="btn-primary" disabled={pending || ticked === 0}>{pending ? "Booking…" : `Book ${ticked} ticked line${ticked === 1 ? "" : "s"}`}</button>;
}

/**
 * The bar above the unmatched statement lines: how many have a suggested account, the buttons to tick them all or
 * none, and the one action that books every ticked line to its suggested account. The tick boxes sit in the table
 * rows and belong to this form through their `form` attribute; the bar counts them as they change.
 */
export function AllocateBar({ action, suggested, unmatched, sure }: {
  action: (fd: FormData) => void | Promise<void>;
  /** Lines with a suggested account, among the unmatched lines shown. */ suggested: number; unmatched: number;
  /** Those whose wording was always booked to that account before (ticked from the start). */ sure: number;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [ticked, setTicked] = useState(sure);
  const boxes = () => [...document.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][form="${ALLOCATE_FORM}"]`)];
  useEffect(() => {
    const count = () => setTicked(boxes().filter((b) => b.checked).length);
    count();
    document.addEventListener("change", count);
    return () => document.removeEventListener("change", count);
  }, []);
  const setAll = (on: boolean) => { for (const b of boxes()) b.checked = on; setTicked(on ? boxes().length : 0); };
  return (
    <form ref={ref} id={ALLOCATE_FORM} action={action} className="card flex flex-wrap items-center gap-x-4 gap-y-2 !py-3 text-sm" data-testid="allocate-bar"
      onSubmit={(e) => { if (!confirm(`Book ${ticked} statement line${ticked === 1 ? "" : "s"} to the suggested account${ticked === 1 ? "" : "s"}? Each one gets a journal entry dated as the line; an entry can be edited or the line unmatched afterwards.`)) e.preventDefault(); }}>
      <p className="min-w-0 flex-1 basis-72">
        <span className="font-medium">{suggested} of {unmatched} unmatched line{unmatched === 1 ? "" : "s"} {suggested === 1 ? "has" : "have"} a suggested account</span> from this chart of accounts.
        <span className="block text-xs text-ink-500">{sure > 0 ? `${sure} ${sure === 1 ? "is" : "are"} ticked already: the same wording was always booked to that account. ` : ""}Check the others, tick the ones that are right, then book them in one go. A line with another account, or one that pays an invoice or a bill, is handled with Match.</span>
      </p>
      <span className="flex flex-wrap items-center gap-3">
        <button type="button" className="text-xs text-brand-600 underline" onClick={() => setAll(true)}>Tick all</button>
        <button type="button" className="text-xs text-brand-600 underline" onClick={() => setAll(false)}>Untick all</button>
        <Submit ticked={ticked} />
      </span>
    </form>
  );
}
