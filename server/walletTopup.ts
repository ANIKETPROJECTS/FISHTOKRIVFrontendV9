type WalletCreditCustomerModel = {
  findOneAndUpdate(filter: any, update: any, options: any): Promise<any>;
  findOne(filter: any): Promise<any>;
};

export type WalletCreditResult = {
  status: "credited" | "already-credited";
  walletBalance: number;
};

export async function creditWalletForTopup(
  model: WalletCreditCustomerModel,
  customerId: string,
  razorpayOrderId: string,
  amount: number,
): Promise<WalletCreditResult> {
  if (!customerId || !razorpayOrderId || !Number.isFinite(amount) || amount <= 0) {
    throw new Error("Invalid wallet top-up details.");
  }

  const idempotencyKey = `wallet-topup:${razorpayOrderId}`;
  const transaction = {
    idempotencyKey,
    orderId: `TOPUP:${razorpayOrderId}`,
    type: "credit",
    amount,
    description: "Wallet top-up via Razorpay",
    createdAt: new Date(),
  };
  const updated = await model.findOneAndUpdate(
    {
      _id: customerId,
      "walletTransactions.idempotencyKey": { $ne: idempotencyKey },
    },
    {
      $inc: { walletBalance: amount },
      $push: { walletTransactions: transaction },
    },
    { new: true },
  );
  if (updated) {
    return { status: "credited", walletBalance: Number(updated.walletBalance ?? 0) };
  }

  const customer = await model.findOne({ _id: customerId });
  if (!customer) throw new Error("Wallet customer was not found.");
  const existingCredit = (customer.walletTransactions ?? []).find(
    (entry: any) => entry.idempotencyKey === idempotencyKey,
  );
  if (
    existingCredit?.type === "credit" &&
    Number(existingCredit.amount) === amount &&
    existingCredit.orderId === transaction.orderId
  ) {
    return { status: "already-credited", walletBalance: Number(customer.walletBalance ?? 0) };
  }
  throw new Error("Could not safely apply this wallet top-up.");
}
