import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFailedRazorpayPaymentState,
  buildSuccessfulRazorpayPaymentState,
  isRazorpayBackgroundGraceExpired,
  isFtwStorefrontOrder,
  isRazorpayHeartbeatStale,
  isRazorpayOrderPaymentComplete,
  isRazorpayPaymentInProgress,
  isSuccessfulRazorpayStatus,
  shouldDeferRazorpayFailure,
  shouldValidatePrePaymentGuards,
} from "./razorpayPayment";
import {
  debitWalletForOrder,
  isWalletDebitEligible,
  shouldDebitWalletAtCheckoutStart,
} from "./walletDebit";
import { creditWalletForTopup } from "./walletTopup";

test("successful Razorpay payments are fully paid for every delivery date/slot", () => {
  const cases = [
    ["today", "current slot"],
    ["tomorrow", "next-day slot"],
    ["later", "current slot"],
    ["later", "next-day slot"],
    ["today", "instant slot"],
  ];

  for (const [deliveryDate, slot] of cases) {
    const state = buildSuccessfulRazorpayPaymentState({
      total: 1249,
      paymentAmount: 1249,
      paymentId: `pay_${deliveryDate}_${slot.replace(/\W/g, "_")}`,
    });

    assert.equal(state.paymentStatus, "completed", `${deliveryDate}/${slot}`);
    assert.equal(state.paidAmount, 1249);
    assert.equal(state.dueAmount, 0);
    assert.equal(state.upiVariant, "RZPAY");
    assert.equal(state.payments.length, 1);
  }
});

test("wallet plus Razorpay payment remains fully paid", () => {
  const state = buildSuccessfulRazorpayPaymentState({
    total: 1249,
    paymentAmount: 1000,
    paymentId: "pay_remainder",
    existingPayments: [
      { mode: "wallet", amount: 249, reference: "" },
    ],
  });

  assert.equal(state.paymentStatus, "completed");
  assert.equal(state.paidAmount, 1249);
  assert.equal(state.dueAmount, 0);
  assert.deepEqual(
    state.payments.map(({ mode, amount, reference }) => ({ mode, amount, reference })),
    [
      { mode: "wallet", amount: 249, reference: "" },
      { mode: "upi", amount: 1000, reference: "pay_remainder" },
    ],
  );
});

test("only captured Razorpay payments are successful", () => {
  for (const status of ["failed", "cancelled", "created", "authorized_pending", "authorized", "refunded"]) {
    assert.equal(isSuccessfulRazorpayStatus(status), false, status);
  }
  assert.equal(isSuccessfulRazorpayStatus("captured"), true);
});

test("an order is finalized only after its saved payment status is complete", () => {
  assert.equal(isRazorpayOrderPaymentComplete("completed"), true);
  assert.equal(isRazorpayOrderPaymentComplete("paid"), true);
  for (const status of ["pending", "failed", "unpaid", "partial", null, undefined]) {
    assert.equal(isRazorpayOrderPaymentComplete(status), false, String(status));
  }
});

test("failed Razorpay payments remain recorded without changing paid totals", () => {
  const state = buildFailedRazorpayPaymentState({
    paymentAmount: 1000,
    paymentId: "pay_failed",
    existingPayments: [
      { mode: "wallet", amount: 249, reference: "" },
      { mode: "upi", amount: 1000, reference: "" },
    ],
  });

  assert.equal(state.paymentStatus, "failed");
  assert.equal(state.upiTransactionId, "pay_failed");
  assert.deepEqual(state.payments, [
    { mode: "wallet", amount: 249, reference: "" },
    { mode: "upi", amount: 1000, reference: "pay_failed", status: "failed" },
  ]);
  assert.equal("paidAmount" in state, false);
  assert.equal("dueAmount" in state, false);
});

test("cancelled and failed attempts are not treated as in-progress payments", () => {
  for (const status of ["created", "failed", "cancelled", "captured", "refunded"]) {
    assert.equal(isRazorpayPaymentInProgress(status), false, status);
  }
  for (const status of ["authorized", "authorized_pending", "pending", "processing"]) {
    assert.equal(isRazorpayPaymentInProgress(status), true, status);
  }
});

test("explicit checkout abandonment fails immediately even if Razorpay reports an in-progress attempt", () => {
  assert.equal(shouldDeferRazorpayFailure(true, false), true);
  assert.equal(shouldDeferRazorpayFailure(true, true), false);
  assert.equal(shouldDeferRazorpayFailure(false, false), false);
});

test("backgrounded checkouts get a grace period before heartbeat recovery marks them failed", () => {
  const backgroundedAt = new Date(100_000);
  assert.equal(isRazorpayBackgroundGraceExpired({
    backgroundedAt,
    nowMs: 100_000 + 14 * 60_000,
    graceMs: 15 * 60_000,
  }), false);
  assert.equal(isRazorpayBackgroundGraceExpired({
    backgroundedAt,
    nowMs: 100_000 + 15 * 60_000,
    graceMs: 15 * 60_000,
  }), true);
  assert.equal(isRazorpayBackgroundGraceExpired({
    backgroundedAt: null,
    nowMs: 100_000,
    graceMs: 15 * 60_000,
  }), true);
});

test("checkout heartbeat expiry uses the last heartbeat, falling back to checkout creation", () => {
  assert.equal(isRazorpayHeartbeatStale({
    lastHeartbeatAt: new Date(95_000),
    createdAt: new Date(0),
    nowMs: 100_000,
    staleAfterMs: 10_000,
  }), false);
  assert.equal(isRazorpayHeartbeatStale({
    lastHeartbeatAt: new Date(80_000),
    createdAt: new Date(0),
    nowMs: 100_000,
    staleAfterMs: 10_000,
  }), true);
  assert.equal(isRazorpayHeartbeatStale({
    lastHeartbeatAt: null,
    createdAt: new Date(80_000),
    nowMs: 100_000,
    staleAfterMs: 10_000,
  }), true);
});

test("pre-payment guards stop re-running after verified capture", () => {
  assert.equal(shouldValidatePrePaymentGuards(false), true);
  assert.equal(shouldValidatePrePaymentGuards(true), false);
});

test("callback retry replaces the existing UPI entry instead of duplicating it", () => {
  const first = buildSuccessfulRazorpayPaymentState({
    total: 500,
    paymentAmount: 500,
    paymentId: "pay_same",
  });
  const retried = buildSuccessfulRazorpayPaymentState({
    total: 500,
    paymentAmount: 500,
    paymentId: "pay_same",
    existingPayments: first.payments,
  });

  assert.equal(retried.payments.filter((p) => p.reference === "pay_same").length, 1);
  assert.equal(retried.paidAmount, 500);
  assert.equal(retried.dueAmount, 0);
});

test("FTW IDs and pre-ID online Razorpay orders are storefront orders", () => {
  assert.equal(isFtwStorefrontOrder({ orderId: "#FTW202608051", source: "online" }), true);
  assert.equal(
    isFtwStorefrontOrder({ source: "online", razorpayOrderId: "order_123" }),
    true,
  );
  assert.equal(isFtwStorefrontOrder({ orderId: "#FTS202608051", source: "admin" }), false);
});

function fakeWalletModel(initialBalance: number) {
  const customer: any = { walletBalance: initialBalance, walletTransactions: [] };
  return {
    customer,
    async findOneAndUpdate(filter: any, update: any) {
      const idempotencyKey = update.$push.walletTransactions.idempotencyKey;
      if (
        customer.walletBalance < update.$inc.walletBalance * -1 ||
        customer.walletTransactions.some((entry: any) => entry.idempotencyKey === idempotencyKey)
      ) return null;
      customer.walletBalance += update.$inc.walletBalance;
      customer.walletTransactions.push(update.$push.walletTransactions);
      return customer;
    },
    async findOne() {
      return customer;
    },
  };
}

test("wallet-only order debits its wallet payment once", async () => {
  const model = fakeWalletModel(10);
  assert.equal(await debitWalletForOrder(model, "customer", "#FTW1", 4), "debited");
  assert.equal(model.customer.walletBalance, 6);
  assert.equal(model.customer.walletTransactions.length, 1);
});

test("successful mixed Wallet ₹3 + UPI ₹1 settlement debits only ₹3", async () => {
  const model = fakeWalletModel(10);
  const state = buildSuccessfulRazorpayPaymentState({
    total: 4,
    paymentAmount: 1,
    paymentId: "pay_1",
    existingPayments: [{ mode: "wallet", amount: 3 }],
  });
  assert.equal(state.paymentStatus, "completed");
  assert.equal(isWalletDebitEligible({
    paymentStatus: state.paymentStatus,
    hasRazorpayOrder: true,
    razorpayVerified: true,
    provisional: false,
  }), true);
  assert.equal(await debitWalletForOrder(model, "customer", "#FTW2", 3), "debited");
  assert.equal(model.customer.walletBalance, 7);
});

test("wallet is debited at provisional Razorpay order creation, before payment", async () => {
  const model = fakeWalletModel(10);
  assert.equal(shouldDebitWalletAtCheckoutStart({
    pendingRazorpayCreation: true,
    paymentStatus: "pending",
    walletAmount: 3,
  }), true);
  assert.equal(isWalletDebitEligible({
    paymentStatus: "pending",
    hasRazorpayOrder: true,
    razorpayVerified: false,
    provisional: false,
  }), false);
  await debitWalletForOrder(model, "customer", "#FTW_PENDING", 3);
  assert.equal(model.customer.walletBalance, 7);
  assert.equal(model.customer.walletTransactions.length, 1);
});

test("failed settlement does not authorize a second wallet debit", async () => {
  const model = fakeWalletModel(7);
  assert.equal(shouldDebitWalletAtCheckoutStart({
    pendingRazorpayCreation: true,
    paymentStatus: "failed",
    walletAmount: 3,
  }), false);
  assert.equal(isWalletDebitEligible({
    paymentStatus: "failed",
    hasRazorpayOrder: true,
    razorpayVerified: false,
    provisional: false,
  }), false);
  assert.equal(model.customer.walletBalance, 7);
  assert.equal(model.customer.walletTransactions.length, 0);
});

test("verified settlement retries do not debit or record a wallet transaction twice", async () => {
  const model = fakeWalletModel(10);
  assert.equal(isWalletDebitEligible({
    paymentStatus: "completed",
    hasRazorpayOrder: true,
    razorpayVerified: true,
    provisional: false,
  }), true);
  assert.equal(await debitWalletForOrder(model, "customer", "#FTW3", 3, "order_3"), "debited");
  assert.equal(await debitWalletForOrder(model, "customer", "#FTW3", 3, "order_3"), "already-debited");
  assert.equal(model.customer.walletBalance, 7);
  assert.equal(model.customer.walletTransactions.length, 1);
});

test("a new Razorpay checkout can reuse an FTW display ID without colliding with an older debit", async () => {
  const model = fakeWalletModel(7);
  model.customer.walletTransactions.push({
    orderId: "#FTW5",
    type: "debit",
    amount: 3,
  });
  assert.equal(await debitWalletForOrder(model, "customer", "#FTW5", 5, "order_new"), "debited");
  assert.equal(model.customer.walletBalance, 2);
  assert.equal(model.customer.walletTransactions.length, 2);
});

test("a new Razorpay checkout with the same amount still uses its unique gateway key", async () => {
  const model = fakeWalletModel(7);
  model.customer.walletTransactions.push({
    orderId: "#FTW6",
    type: "debit",
    amount: 3,
  });
  assert.equal(await debitWalletForOrder(model, "customer", "#FTW6", 3, "order_new"), "debited");
  assert.equal(model.customer.walletBalance, 4);
  assert.equal(model.customer.walletTransactions.length, 2);
});

test("insufficient wallet balance rejects the debit without changing records", async () => {
  const model = fakeWalletModel(2);
  await assert.rejects(
    debitWalletForOrder(model, "customer", "#FTW4", 3),
    /Insufficient wallet balance/,
  );
  assert.equal(model.customer.walletBalance, 2);
  assert.equal(model.customer.walletTransactions.length, 0);
});

test("a captured wallet top-up credits balance and ledger exactly once on retries", async () => {
  const customer: any = { walletBalance: 12, walletTransactions: [] };
  const model: any = {
    async findOneAndUpdate(filter: any, update: any) {
      const key = update.$push.walletTransactions.idempotencyKey;
      if (
        filter._id !== "customer" ||
        customer.walletTransactions.some((entry: any) => entry.idempotencyKey === key)
      ) return null;
      customer.walletBalance += update.$inc.walletBalance;
      customer.walletTransactions.push(update.$push.walletTransactions);
      return customer;
    },
    async findOne() {
      return customer;
    },
  };

  assert.deepEqual(await creditWalletForTopup(model, "customer", "order_topup_1", 50), {
    status: "credited",
    walletBalance: 62,
  });
  assert.deepEqual(await creditWalletForTopup(model, "customer", "order_topup_1", 50), {
    status: "already-credited",
    walletBalance: 62,
  });
  assert.equal(customer.walletTransactions.length, 1);
});

test("wallet top-up idempotency rejects a conflicting amount", async () => {
  const customer: any = {
    walletBalance: 62,
    walletTransactions: [{
      idempotencyKey: "wallet-topup:order_topup_1",
      orderId: "TOPUP:order_topup_1",
      type: "credit",
      amount: 50,
    }],
  };
  const model: any = {
    async findOneAndUpdate() { return null; },
    async findOne() { return customer; },
  };

  await assert.rejects(
    creditWalletForTopup(model, "customer", "order_topup_1", 75),
    /Could not safely apply/,
  );
  assert.equal(customer.walletBalance, 62);
  assert.equal(customer.walletTransactions.length, 1);
});