"use client";
import { useEffect, useRef, useState } from "react";
import { currenciesInName } from "@/lib/bank-sections";

/**
 * For a form with a name field and a currency select (a new bank account): the currency follows the code typed in the
 * name ("OCBC - USD" selects USD) until the user picks a currency by hand, and a line says so. When the two still
 * disagree, the line asks which one is right. An account saved as "OCBC - USD" in IDR is how a statement's USD lines
 * once had nowhere to go.
 */
export function CurrencyFromName({ nameField = "name", currencyField = "currency", className = "text-xs" }: { nameField?: string; currencyField?: string; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [note, setNote] = useState<{ text: string; warn: boolean } | null>(null);
  useEffect(() => {
    const form = ref.current?.closest("form");
    const name = form?.elements.namedItem(nameField);
    const select = form?.elements.namedItem(currencyField);
    if (!(name instanceof HTMLInputElement) || !(select instanceof HTMLSelectElement)) return;
    let byHand = false;
    // True while this component itself changes the select, so that change is not taken for the user's choice.
    let own = false;
    const check = () => {
      const named = currenciesInName(name.value);
      const code = named.length === 1 ? named[0] : undefined;
      if (!code || select.value === code) { setNote((n) => (n && !n.warn && code ? n : null)); return; }
      if (!byHand && [...select.options].some((o) => o.value === code)) {
        select.value = code;
        // MoneyInput and the other fields of the form follow the select through its change event.
        own = true;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        own = false;
        setNote({ text: `Currency set to ${code}, as in the name.`, warn: false });
      } else {
        setNote({ text: `The name says ${code} and the currency is ${select.value}: check which one is right before saving.`, warn: true });
      }
    };
    const onPick = () => { if (own) return; byHand = true; check(); };
    name.addEventListener("input", check);
    select.addEventListener("change", onPick);
    return () => { name.removeEventListener("input", check); select.removeEventListener("change", onPick); };
  }, [nameField, currencyField]);
  return <p ref={ref} className={`${className} ${note ? (note.warn ? "text-amber-800" : "text-ink-500") : "hidden"}`} role="status" data-testid="currency-from-name">{note?.text}</p>;
}
