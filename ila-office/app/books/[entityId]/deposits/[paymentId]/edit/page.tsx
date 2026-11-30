import { MoneyMoveEditPage } from "../../../money/MoneyMoveEdit";
import type { Search } from "../../../shared";
import { updateDepositAction } from "../../actions";

export const dynamic = "force-dynamic";

export default async function EditDeposit(props: { params: Promise<{ entityId: string; paymentId: string }>; searchParams: Search }) {
  return <MoneyMoveEditPage kind="deposit" action={updateDepositAction} {...props} />;
}
