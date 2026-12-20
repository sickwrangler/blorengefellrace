import crypto from "node:crypto";

export const INITIAL_CONFIRMATION_TEMPLATES = Object.freeze([
  "entry_confirmed",
  "entry_confirmed_declaration_required"
]);

const active = (registration) => !["cancelled", "place_released", "withdrawn"].includes(registration.entryStatus) && !registration.deletedAt;
const sent = (receipt) => receipt.delivery === "sent";

function paymentFor(state, registration) {
  return (state.payments ?? []).find((payment) => payment.registrationId === registration.id || payment.registrationIds?.includes(registration.id));
}

function declarationComplete(state, registration) {
  return registration.declarationStatus === "complete" || (state.declarations ?? []).some((item) => item.registrationId === registration.id && !item.revokedAt);
}

export function expectedConfirmationTemplate(state, registration) {
  return declarationComplete(state, registration) ? "entry_confirmed" : "entry_confirmed_declaration_required";
}

export function expectedConfirmationRegistrations(state) {
  return (state.registrations ?? []).filter((registration) => {
    const payment = paymentFor(state, registration);
    return active(registration) && registration.entryStatus === "accepted" && registration.placeStatus === "confirmed" && payment?.status === "paid" && !payment.entryMailSuppressedAt && !payment.refundedRegistrationIds?.includes(registration.id);
  });
}

function confirmationReceipts(state, registration) {
  return (state.communications ?? []).filter((receipt) => receipt.registrationId === registration.id && INITIAL_CONFIRMATION_TEMPLATES.includes(receipt.template));
}

export function confirmationRecoveryPlan(state) {
  return expectedConfirmationRegistrations(state).flatMap((registration) => {
    const receipts = confirmationReceipts(state, registration);
    if (receipts.some(sent)) return [];
    return [{
      registrationId: registration.id,
      expectedTemplate: expectedConfirmationTemplate(state, registration),
      reason: receipts.length ? "failed" : "missing",
      receiptCount: receipts.length
    }];
  });
}

export function recoveryFingerprint(plan) {
  const canonical = plan.map(({ registrationId, expectedTemplate, reason, receiptCount }) => `${registrationId}:${expectedTemplate}:${reason}:${receiptCount}`).sort().join("|");
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export function reconcileEmailHealth(state, at = new Date()) {
  const expected = expectedConfirmationRegistrations(state);
  let sentCount = 0; let failed = 0; let missing = 0; let withProviderReference = 0;
  for (const registration of expected) {
    const receipts = confirmationReceipts(state, registration);
    const successful = receipts.find(sent);
    if (successful) sentCount += 1;
    else if (receipts.length) failed += 1;
    else missing += 1;
    if (receipts.some((receipt) => receipt.providerReference)) withProviderReference += 1;
  }
  const initial = new Set(INITIAL_CONFIRMATION_TEMPLATES);
  const otherReceipts = (state.communications ?? []).filter((receipt) => !initial.has(receipt.template));
  const other = otherReceipts.reduce((summary, receipt) => {
    const key = receipt.template ?? "unknown";
    summary[key] ??= { sent: 0, failed: 0, pending: 0 };
    const status = sent(receipt) ? "sent" : receipt.delivery === "failed" ? "failed" : "pending";
    summary[key][status] += 1;
    return summary;
  }, {});
  const failedReceipts = (state.communications ?? []).filter((receipt) => receipt.delivery === "failed");
  // Preserve every receipt. Only current confirmation obligations can enter automatic recovery.
  const recovery = confirmationRecoveryPlan(state);
  const outstanding = new Set(recovery.filter(item => item.reason === "failed").map(item => item.registrationId));
  const unresolved = failedReceipts.filter(item => initial.has(item.template) && outstanding.has(item.registrationId));
  const oldestFailedAt = unresolved.map((receipt) => new Date(receipt.createdAt).valueOf()).filter(Number.isFinite).sort((a, b) => a - b)[0];
  return {
    asAt: new Date(at).toISOString(),
    expectedConfirmations: expected.length,
    initialConfirmations: { sent: sentCount, failed, missing, withProviderReference },
    otherCommunications: other,
    failedCommunicationBacklog: outstanding.size,
    failedReceiptHistory: {
      total: failedReceipts.length,
      other: failedReceipts.filter(item => !initial.has(item.template)).length
    },
    oldestFailedCommunicationAgeMinutes: oldestFailedAt === undefined ? null : Math.max(0, Math.floor((new Date(at).valueOf() - oldestFailedAt) / 60_000)),
    recovery: { required: recovery.length, failed: recovery.filter((item) => item.reason === "failed").length, missing: recovery.filter((item) => item.reason === "missing").length, fingerprint: recoveryFingerprint(recovery) }
  };
}
