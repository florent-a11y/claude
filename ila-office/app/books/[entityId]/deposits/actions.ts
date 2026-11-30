"use server";
import { createMoneyMove, updateMoneyMoveFromPage, voidMoneyMoveFromPage } from "../money/shared";

export async function createDepositAction(entityId: string, fd: FormData) {
  await createMoneyMove("deposit", entityId, fd);
}

export async function voidDepositAction(entityId: string, paymentId: string) {
  await voidMoneyMoveFromPage("deposit", entityId, paymentId);
}

export async function updateDepositAction(entityId: string, paymentId: string, fd: FormData) {
  await updateMoneyMoveFromPage("deposit", entityId, paymentId, fd);
}
