import { misnamedCurrency } from "@/lib/bank-sections";
import { Notice } from "@/components/ui";
import { SubmitButton } from "@/components/client";
import { switchBankCurrencyAction } from "./actions";

/**
 * Bank accounts named for one currency and kept in another ("OCBC - USD" saved with the form's default, IDR), with a
 * one-click correction while no statement line is stored on them. Shown on the Bank and Reconciliation pages: such an
 * account shows no statement and reconciles in the wrong currency until it is corrected.
 */
export function MisnamedBanks({ entityId, banks, writable, backTo }: {
  entityId: string;
  /** Active bank accounts with the number of statement lines stored on each. */
  banks: Array<{ id: string; name: string; currency: string; lines: number }>;
  writable: boolean;
  /** Page to come back to after the correction. */
  backTo: string;
}) {
  const wrong = banks.flatMap((b) => { const named = misnamedCurrency(b); return named ? [{ ...b, named }] : []; });
  if (wrong.length === 0) return null;
  return (
    <Notice>
      <ul className="space-y-2" data-testid="misnamed-banks">
        {wrong.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span><span className="font-medium">{b.name}</span> is kept in {b.currency}, though its name says {b.named}.{" "}
              {b.lines === 0
                ? `A statement's ${b.named} lines cannot go to it until its currency is ${b.named}.`
                : `It holds ${b.lines} statement line${b.lines === 1 ? "" : "s"} in ${b.currency}, so its currency can no longer change: rename it, or add a separate ${b.named} account.`}
            </span>
            {writable && b.lines === 0 && <form action={switchBankCurrencyAction.bind(null, entityId, b.id, b.named, backTo)}><SubmitButton className="btn-secondary !px-2 !py-1 text-xs" pendingText="Switching…">Switch it to {b.named}</SubmitButton></form>}
          </li>
        ))}
      </ul>
    </Notice>
  );
}
