"use server";
import { createMoneyMove, updateMoneyMoveFromPage, voidMoneyMoveFromPage } from "../money/shared";

export async function createExpenseAction(entityId: string, fd: FormData) {
  await createMoneyMove("expense", entityId, fd);
}

export async function voidExpenseAction(entityId: string, paymentId: string) {
  await voidMoneyMoveFromPage("expense", entityId, paymentId);
}

export async function updateExpenseAction(entityId: string, paymentId: string, fd: FormData) {
  await updateMoneyMoveFromPage("expense", entityId, paymentId, fd);
}
