import { MoneyMoveEditPage } from "../../../money/MoneyMoveEdit";
import type { Search } from "../../../shared";
import { updateExpenseAction } from "../../actions";

export const dynamic = "force-dynamic";

export default async function EditExpense(props: { params: Promise<{ entityId: string; paymentId: string }>; searchParams: Search }) {
  return <MoneyMoveEditPage kind="expense" action={updateExpenseAction} {...props} />;
}
