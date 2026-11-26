type WalletCustomerModel = {
  findOneAndUpdate(filter: any, update: any, options: any): Promise<any>;
  findOne(filter: any): Promise<any>;
};

export type WalletDebitResult = "debited" | "already-debited";

export function isWalletDebitEligible({
  paymentStatus,
  hasRazorpayOrder,
  razorpayVerified,
  provisional,
}: {
  paymentStatus: unknown;
  hasRazorpayOrder: boolean;
  razorpayVerified: boolean;
  provisional: boolean;
}): boolean {
  const status = String(paymentStatus ?? "").toLowerCase();
  if (provisional || status === "pending" || status === "failed") return false;
  return !hasRazorpayOrder || razorpayVerified;
}

export function shouldDebitWalletAtCheckoutStart({
  pendingRazorpayCreation,
  paymentStatus,
  walletAmount,
}: {
  pendingRazorpayCreation: boolean;
  paymentStatus: unknown;
  walletAmount: number;
}): boolean {
  return (
    pendingRazorpayCreation &&
    String(paymentStatus ?? "").toLowerCase() === "pending" &&
    Number.isFinite(walletAmount) &&
    walletAmount > 0
  );
}

export async function debitWalletForOrder(
  model: WalletCustomerModel,
  customerId: string,
  orderId: string,
  amount: number,
  idempotencyKey = orderId,
): Promise<WalletDebitResult> {
  if (!customerId || !orderId || !idempotencyKey || !Number.isFinite(amount) || amount <= 0) {
    throw new Error("Invalid wallet debit details.");
  }

  const debit = {
    idempotencyKey,
    orderId,
    type: "debit",
    amount,
    description: `Wallet used for order ${orderId}`,
    createdAt: new Date(),
  };
  const updated = await model.findOneAndUpdate(
    {
      _id: customerId,
      walletBalance: { $gte: amount },
      "walletTransactions.idempotencyKey": { $ne: idempotencyKey },
    },
    {
      $inc: { walletBalance: -amount },
      $push: { walletTransactions: debit },
    },
    { new: true },
  );
  if (updated) return "debited";

  const customer = await model.findOne({ _id: customerId });
  if (!customer) throw new Error("Wallet customer was not found.");
  const transactions = customer.walletTransactions ?? [];
  const existingByKey = transactions.find(
    (transaction: any) => transaction.idempotencyKey === idempotencyKey,
  );
  if (existingByKey) {
    if (existingByKey.type === "debit" && Number(existingByKey.amount) === amount) {
      return "already-debited";
    }
    throw new Error("A different wallet transaction already exists for this checkout.");
  }

  // Older debits did not persist a gateway idempotency key. Preserve exact
  // retries when amount and FTW order ID match; permit a new gateway checkout
  // when a deleted provisional order caused that display ID to be reused.
  const legacyDebit = idempotencyKey === orderId
    ? transactions.find(
        (transaction: any) =>
          !transaction.idempotencyKey &&
          transaction.orderId === orderId &&
          transaction.type === "debit" &&
          Number(transaction.amount) === amount,
      )
    : null;
  if (legacyDebit) {
    return "already-debited";
  }
  const currentBalance = Number(customer.walletBalance ?? 0);
  if (currentBalance < amount) throw new Error("Insufficient wallet balance.");
  throw new Error("Wallet debit could not be applied; please retry.");
}
