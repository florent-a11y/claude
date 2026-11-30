import { Notice } from "@/components/ui";
import type { BankAccount } from "@/lib/types";

/**
 * Said once, on the page load that connected them: the bank and cash accounts that were already in the chart of
 * accounts (a chart migrated from QuickBooks) and now have their place under Bank and Reconciliation
 * (lib/bank-accounts.ts `linkChartBanks`).
 */
export function ConnectedBanks({ banks }: { banks: BankAccount[] }) {
  if (banks.length === 0) return null;
  return (
    <Notice tone="blue">
      <span data-testid="connected-banks">
        <span className="font-medium">{banks.length} bank account{banks.length === 1 ? "" : "s"} of the chart of accounts {banks.length === 1 ? "is" : "are"} now connected here:</span>{" "}
        {banks.map((b) => `${b.name} (${b.currency})`).join(", ")}. Nothing was created in the chart: each one uses the account that was already there, with its history.
        Check the currency of each, and add the bank and the account number under Edit account details. One that is not a bank account can be deactivated.
      </span>
    </Notice>
  );
}
