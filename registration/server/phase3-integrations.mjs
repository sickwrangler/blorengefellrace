import crypto from "node:crypto";
import { acceptedWaitingListRegistration, beforeRace, needsLatePaymentReview, capacitySummary, expireWaitingListOffers, hasWaivedEntryFee, waitingListPriorityActive } from "./phase3-domain.mjs";

export const CHECKOUT_RESERVATION_MINUTES = 30;
export const PAYMENT_CURRENCY = "gbp";
export const STRIPE_WEBHOOK_EVENTS = Object.freeze([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
  "refund.failed"
]);

const iso = (value = new Date()) => new Date(value).toISOString();
const activeRegistration = (entry) => entry && !entry.deletedAt && !["cancelled", "place_released", "withdrawn"].includes(entry.entryStatus);
const eventId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

function audit(state, action, registrationId, detail = {}, at = new Date(), actorType = "system") {
  state.auditEvents.push({ id: eventId("audit"), occurredAt: iso(at), actorType, actorId: null, action, subjectId: registrationId, before: null, after: detail, environment: state.environment });
}

export function assertStripeDevelopmentConfiguration({ environment, secretKey, webhookSecret }) {
  if (environment !== "development") throw new Error("Stripe integration is restricted to the isolated development environment.");
  if (/^(?:sk|rk)_live_/i.test(String(secretKey ?? ""))) throw new Error("Stripe live credentials are forbidden in development.");
  if (!/^(?:sk|rk)_test_/i.test(String(secretKey ?? ""))) throw new Error("A Stripe test secret or restricted key is required.");
  if (!/^whsec_[A-Za-z0-9_]+$/.test(String(webhookSecret ?? ""))) throw new Error("A Stripe webhook signing secret is required.");
  return { mode: "test" };
}

export function assertStripeProductionConfiguration({ environment, secretKey, webhookSecret }) {
  if (environment !== "production") throw new Error("Stripe live integration is restricted to production.");
  if (!/^(?:sk|rk)_live_/i.test(String(secretKey ?? ""))) throw new Error("A Stripe live secret or restricted key is required.");
  if (/^(?:sk|rk)_test_/i.test(String(secretKey ?? ""))) throw new Error("Stripe sandbox credentials are forbidden in production.");
  if (!/^whsec_[A-Za-z0-9_]+$/.test(String(webhookSecret ?? ""))) throw new Error("A Stripe webhook signing secret is required.");
  return { mode: "live" };
}

export function createStripeGateway({ stripe, environment = "development", secretKey, webhookSecret, reservationMinutes = CHECKOUT_RESERVATION_MINUTES }) {
  const { mode } = environment === "production"
    ? assertStripeProductionConfiguration({ environment, secretKey, webhookSecret })
    : assertStripeDevelopmentConfiguration({ environment, secretKey, webhookSecret });
  if (!stripe?.checkout?.sessions?.create || !stripe?.webhooks?.constructEvent || !stripe?.refunds?.create) throw new Error("Stripe SDK client is incomplete.");
  if (reservationMinutes !== CHECKOUT_RESERVATION_MINUTES) throw new Error("Checkout reservations must be 30 minutes.");
  return Object.freeze({
    kind: `stripe-${mode}`,
    mode,
    reservationMinutes,
    async createCheckoutSession({ registrationId, paymentId, priorCheckoutSessionId, amountPence, currency = PAYMENT_CURRENCY, successUrl, cancelUrl, at = new Date() }) {
      if (!Number.isInteger(amountPence) || amountPence < 1 || currency !== PAYMENT_CURRENCY) throw new Error("Invalid server-calculated Checkout price.");
      const expiresAt = Math.floor(new Date(at).getTime() / 1000) + reservationMinutes * 60;
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: [{ quantity: 1, price_data: { currency, unit_amount: amountPence, product_data: { name: "Blorenge Fell Race entry" } } }],
        expires_at: expiresAt,
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata: { registrationId, paymentId }
      }, { idempotencyKey: priorCheckoutSessionId ? `checkout-${paymentId}-${priorCheckoutSessionId}` : `checkout-${paymentId}` });
      return { id: session.id, url: session.url, expiresAt: new Date(expiresAt * 1000).toISOString() };
    },
    async createOrderCheckoutSession({ orderId, paymentId, checkoutAttemptId, runnerPricesPence, successUrl, cancelUrl, at = new Date() }) {
      if (!Array.isArray(runnerPricesPence) || runnerPricesPence.length < 1 || runnerPricesPence.some((amount) => !Number.isInteger(amount) || amount < 1)) throw new Error("Invalid server-calculated order price.");
      if (!checkoutAttemptId) throw new Error("A Checkout attempt identifier is required.");
      const expiresAt = Math.floor(new Date(at).getTime() / 1000) + reservationMinutes * 60;
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: runnerPricesPence.map((unit_amount) => ({ quantity: 1, price_data: { currency: PAYMENT_CURRENCY, unit_amount, product_data: { name: "Blorenge Fell Race entry" } } })),
        expires_at: expiresAt,
        success_url: successUrl,
        cancel_url: cancelUrl,
        metadata: { orderId, paymentId, runnerCount: String(runnerPricesPence.length) }
      }, { idempotencyKey: `checkout-order-${paymentId}-${checkoutAttemptId}` });
      return { id: session.id, url: session.url, expiresAt: new Date(expiresAt * 1000).toISOString() };
    },
    retrieveCheckoutSession(sessionId) {
      return stripe.checkout.sessions.retrieve(sessionId, { expand: ["payment_intent.latest_charge"] });
    },
    verifyWebhook(rawBody, signature) {
      if (!(typeof rawBody === "string" || Buffer.isBuffer(rawBody)) || !signature) throw new Error("Stripe webhook signature verification failed.");
      return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
    },
    async createFullRefund({ paymentIntentId, paymentId }) {
      if (!paymentIntentId) throw new Error("A reconciled Stripe payment is required for refund.");
      return stripe.refunds.create({ payment_intent: paymentIntentId }, { idempotencyKey: `refund-${paymentId}` });
    },
    async createPartialRefund({ paymentIntentId, paymentId, registrationId, amountPence }) {
      if (!paymentIntentId || !Number.isInteger(amountPence) || amountPence < 1) throw new Error("A valid reconciled payment and refund amount are required.");
      return stripe.refunds.create({ payment_intent: paymentIntentId, amount: amountPence, metadata: { registrationId } }, { idempotencyKey: `refund-${paymentId}-${registrationId}` });
    }
  });
}

function paymentFor(state, registrationId) {
  return state.payments.find((item) => item.registrationId === registrationId || item.registrationIds?.includes(registrationId));
}

export async function beginStripeCheckout(state, registrationId, gateway, { successUrl, cancelUrl, at = new Date() } = {}) {
  const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
  const runner = state.runners.find((item) => item.id === registration?.runnerId);
  const payment = paymentFor(state, registrationId);
  if (!registration || !runner || !payment) return { ok: false, code: "NOT_FOUND" };
  if (payment.status === "payment_review") return { ok: false, code: "PAYMENT_REVIEW_REQUIRED" };
  if (payment.status === "paid") return { ok: false, code: "ALREADY_PAID" };
  const waitingListEntry = acceptedWaitingListRegistration(state, registrationId);
  if (waitingListEntry && (waitingListCheckoutNeedsReview(payment, at) || ["processing", "refunded"].includes(payment.status))) {
    return { ok: false, code: "PAYMENT_REVIEW_REQUIRED" };
  }
  if (payment.status === "checkout_pending" && new Date(payment.checkoutExpiresAt) > new Date(at)) return { ok: true, duplicate: true, checkoutUrl: payment.checkoutUrl, expiresAt: payment.checkoutExpiresAt };
  if (registration.placeStatus === "none") {
    if (waitingListPriorityActive(state)) return { ok: false, code: "WAITING_LIST_PRIORITY" };
    if (capacitySummary(state).remaining < 1) return { ok: false, code: "CAPACITY_FULL" };
    registration.placeStatus = "payment_reserved";
  }
  const created = await gateway.createCheckoutSession({ registrationId, paymentId: payment.id, priorCheckoutSessionId: waitingListEntry ? payment.checkoutSessionId : null, amountPence: payment.priceActuallyChargedPence, currency: PAYMENT_CURRENCY, successUrl, cancelUrl, at });
  if (!created?.id || !created?.url || !created?.expiresAt) return { ok: false, code: "CHECKOUT_CREATE_FAILED" };
  Object.assign(payment, {
    provider: "stripe", providerMode: gateway.mode, status: "checkout_pending", checkoutSessionId: created.id, checkoutCreatedAt: iso(at),
    checkoutUrl: created.url, checkoutExpiresAt: created.expiresAt, expectedAmountPence: payment.priceActuallyChargedPence,
    actualPaidAmountPence: null, currency: PAYMENT_CURRENCY, paymentIntentId: null, completedAt: null,
    refundState: "not_requested", webhookReconciliationState: "awaiting_event", updatedAt: iso(at), externalCall: true
  });
  registration.updatedAt = iso(at);
  audit(state, "stripe_checkout_created", registrationId, { expiresAt: created.expiresAt, expectedAmountPence: payment.expectedAmountPence, currency: PAYMENT_CURRENCY }, at);
  return { ok: true, checkoutUrl: created.url, expiresAt: created.expiresAt };
}

function stripeObject(event) { return event?.data?.object ?? {}; }
export function validPaymentIntent(object) {
  const id = object.payment_intent?.id ?? object.payment_intent;
  return typeof id === "string" && id.trim().length > 0;
}

export function findPaymentForStripeEvent(state, object) {
  const intentId = typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id;
  const present = (value) => typeof value === "string" && value.length > 0;
  const matches = state.payments.filter((item) =>
    (present(object.id) && item.checkoutSessionId === object.id) ||
    (present(intentId) && item.paymentIntentId === intentId));
  if (!matches.length) return { ok: false, code: "PAYMENT_NOT_FOUND" };
  if (matches.length !== 1) return { ok: false, code: "PAYMENT_MATCH_AMBIGUOUS" };
  const payment = matches[0];
  const metadata = object.metadata ?? {};
  if ((metadata.paymentId && metadata.paymentId !== payment.id) ||
      (metadata.registrationId && metadata.registrationId !== payment.registrationId && !payment.registrationIds?.includes(metadata.registrationId)) ||
      (metadata.orderId && metadata.orderId !== payment.orderId) ||
      (present(intentId) && present(payment.paymentIntentId) && intentId !== payment.paymentIntentId)) {
    return { ok: false, code: "PAYMENT_MISMATCH" };
  }
  return { ok: true, payment };
}

export function reconcileStripeEvent(state, event, { at = new Date() } = {}) {
  if (!event?.id || !STRIPE_WEBHOOK_EVENTS.includes(event.type)) return { ok: false, code: "UNSUPPORTED_EVENT" };
  state.processedPaymentEvents ??= [];
  if (state.processedPaymentEvents.some((item) => item.id === event.id)) return { ok: true, duplicate: true };
  const object = stripeObject(event);
  const match = findPaymentForStripeEvent(state, object);
  if (!match.ok) return match;
  const { payment } = match;
  const registration = state.registrations.find((item) => item.id === payment.registrationId);
  if (!registration) return { ok: false, code: "NOT_FOUND" };
  if (event.type.startsWith("checkout.session.") && (!object.id || object.id !== payment.checkoutSessionId)) return { ok: false, code: "PAYMENT_MISMATCH" };
  if (payment.status === "payment_review" && event.type.startsWith("checkout.session.")) {
    state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
    return { ok: true, manualReview: true, duplicate: true };
  }
  const success = ["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type);
  if (success) {
    if (payment.status === "paid" || payment.status === "refunded") {
      if ((object.amount_total ?? object.amount_received) !== payment.expectedAmountPence || String(object.currency ?? "").toLowerCase() !== payment.currency) return { ok: false, code: "PAYMENT_MISMATCH" };
      resolveReservationReview(state, payment, "payment_confirmed", at);
      state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
      return { ok: true, duplicate: true };
    }
    if (!activeRegistration(registration)) return { ok: false, code: "ENTRY_INACTIVE" };
    const paid = object.amount_total ?? object.amount_received;
    const currency = String(object.currency ?? "").toLowerCase();
    if (paid !== payment.expectedAmountPence || currency !== payment.currency) {
      payment.webhookReconciliationState = "amount_or_currency_mismatch";
      audit(state, "stripe_payment_reconciliation_failed", registration.id, { reason: "amount_or_currency_mismatch" }, at);
      return { ok: false, code: "PAYMENT_MISMATCH" };
    }
    if (object.payment_status !== "paid") {
      if (event.type !== "checkout.session.completed" || object.payment_status !== "unpaid") return { ok: false, code: "PAYMENT_NOT_CONFIRMED" };
      payment.status = "processing"; payment.webhookReconciliationState = "awaiting_async_payment"; payment.updatedAt = iso(at);
      state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
      audit(state, "stripe_payment_processing", registration.id, {}, at);
      return { ok: true, paymentStatus: payment.status, placeStatus: registration.placeStatus };
    }
    if (!validPaymentIntent(object)) return { ok: false, code: "PAYMENT_NOT_CONFIRMED" };
    if (needsLatePaymentReview(state, [registration], payment.checkoutCreatedAt, at)) {
      Object.assign(payment, { status: "payment_review", actualPaidAmountPence: paid,
        paymentIntentId: object.payment_intent?.id ?? object.payment_intent ?? payment.paymentIntentId,
        completedAt: iso(at), updatedAt: iso(at), webhookReconciliationState: "manual_review" });
      state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
      audit(state, "stripe_payment_review", registration.id, { reason: "late_or_unverified_reservation", paid }, at);
      return { ok: true, manualReview: true, paymentStatus: payment.status, placeStatus: registration.placeStatus };
    }
    if (registration.placeStatus !== "payment_reserved" && registration.placeStatus !== "confirmed" && capacitySummary(state).remaining < 1) {
      return { ok: false, code: "PAID_CAPACITY_CONFLICT" };
    }
    if (acceptedWaitingListRegistration(state, registration.id)) registration.entryStatus = "accepted";
    registration.placeStatus = "confirmed";
    if (!beforeRace(state, at)) payment.entryMailSuppressedAt = iso(at);
    payment.status = "paid"; payment.actualPaidAmountPence = paid; payment.paymentIntentId = typeof object.payment_intent === "string" ? object.payment_intent : object.payment_intent?.id ?? payment.paymentIntentId;
    payment.completedAt = iso(at); payment.webhookReconciliationState = "reconciled";
    resolveReservationReview(state, payment, "payment_confirmed", at);
    audit(state, "stripe_payment_confirmed", registration.id, { actualPaidAmountPence: paid, currency }, at);
  } else if (event.type === "checkout.session.expired" || event.type === "checkout.session.async_payment_failed") {
    if (["paid", "refunded"].includes(payment.status)) {
      state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
      return { ok: true, duplicate: true };
    }
    payment.status = event.type === "checkout.session.expired" ? "expired" : "failed";
    payment.webhookReconciliationState = "reconciled"; registration.placeStatus = "none";
    resolveReservationReview(state, payment, "provider_nonpayment_confirmed", at);
    audit(state, event.type === "checkout.session.expired" ? "stripe_checkout_expired" : "stripe_payment_failed", registration.id, {}, at);
  } else if (event.type === "charge.refunded") {
    if (payment.status === "refunded") {
      state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
      return { ok: true, duplicate: true };
    }
    payment.status = "refunded"; payment.refundState = "refunded"; payment.refundedAt = iso(at);
    if (registration.entryStatus !== "withdrawn") registration.entryStatus = "place_released";
    registration.placeStatus = "none";
    audit(state, "stripe_refund_reconciled", registration.id, {}, at);
  } else if (event.type === "refund.failed") {
    payment.refundState = "failed";
    audit(state, "stripe_refund_failed", registration.id, {}, at);
  }
  payment.updatedAt = iso(at); registration.updatedAt = iso(at);
  state.processedPaymentEvents.push({ id: event.id, type: event.type, processedAt: iso(at) });
  return { ok: true, paymentStatus: payment.status, placeStatus: registration.placeStatus };
}

function waitingListCheckoutNeedsReview(payment, at) {
  return Boolean(payment.checkoutSessionId && (
    ["locally_expired_awaiting_webhook", "reservation_review_required"].includes(payment.webhookReconciliationState)
    || (payment.status === "checkout_pending" && new Date(payment.checkoutExpiresAt) <= new Date(at))
  ));
}

export function runnerPaymentState(state, registrationId, at = new Date()) {
  if (state.registrations.some((entry) => entry.id === registrationId && hasWaivedEntryFee(entry))) {
    return { ok: true, state: "fee_waived", label: "Entry fee waived", canRetry: false };
  }
  const payment = paymentFor(state, registrationId);
  if (!payment) return { ok: false, code: "NOT_FOUND" };
  const labels = { created: "Continue to payment", not_configured: "Continue to payment", checkout_pending: "Awaiting payment", processing: "Payment processing", paid: "Entry confirmed", payment_review: "Payment needs checking", failed: "Payment unsuccessful", abandoned: "Payment session expired", expired: "Payment session expired", refunded: "Refund completed" };
  const needsReview = acceptedWaitingListRegistration(state, registrationId) && waitingListCheckoutNeedsReview(payment, at);
  const status = needsReview ? "payment_review" : payment.status;
  return { ok: true, state: status, label: labels[status] ?? "Payment processing", canRetry: ["failed", "expired"].includes(status) };
}

// Review holds remain capacity reservations until provider evidence resolves them.
// The organiser owns the queue; crossing the review deadline escalates, never releases.
export const PAYMENT_RESERVATION_REVIEW_HOURS = 2;
export function waitingListPaymentReviews(state, at = new Date()) {
  return state.payments.filter((payment) => payment.reservationReview?.status === "open")
    .map((payment) => ({ paymentId: payment.id, registrationId: payment.registrationId,
      ...payment.reservationReview, overdue: new Date(payment.reservationReview.dueAt) <= new Date(at) }));
}
function resolveReservationReview(state, payment, outcome, at) {
  if (payment.reservationReview?.status !== "open") return;
  Object.assign(payment.reservationReview, { status: "resolved", outcome, resolvedAt: iso(at) });
  audit(state, "payment_reservation_review_resolved", payment.registrationId, { outcome }, at);
}

export function expireStalePaymentReservations(state, at = new Date()) {
  let expired = 0;
  for (const payment of state.payments.filter((item) => ["checkout_pending", "processing"].includes(item.status) && new Date(item.checkoutExpiresAt) <= new Date(at))) {
    const registration = state.registrations.find((item) => item.id === payment.registrationId);
    // A local deadline is not evidence that Stripe failed to collect payment.
    // Keep an existing direct-offer reservation counted until provider evidence
    // resolves it. Never reacquire a reservation already released historically.
    if (registration?.placeStatus === "payment_reserved" && payment.checkoutSessionId && acceptedWaitingListRegistration(state, registration.id)) {
      if (payment.reservationReview?.status === "open") continue;
      payment.status = "processing";
      payment.webhookReconciliationState = "reservation_review_required";
      payment.reservationReview = { status: "open", ownerRole: "organiser", openedAt: iso(at),
        dueAt: new Date(new Date(at).getTime() + PAYMENT_RESERVATION_REVIEW_HOURS * 3_600_000).toISOString(),
        reason: "checkout_confirmation_missing" };
      payment.updatedAt = iso(at);
      audit(state, "payment_reservation_review_required", registration.id, {}, at);
      continue;
    }
    if (payment.status !== "checkout_pending") continue;
    payment.status = "expired"; payment.webhookReconciliationState = "locally_expired_awaiting_webhook"; payment.updatedAt = iso(at);
    if (registration && registration.placeStatus !== "confirmed") { registration.placeStatus = "none"; registration.updatedAt = iso(at); }
    audit(state, "payment_reservation_expired", payment.registrationId, {}, at); expired += 1;
  }
  return { ok: true, expired };
}

export function prepareApprovedStripeRefund(state, refundRequestId, actor, at = new Date()) {
  const request = state.refundRequests.find((item) => item.id === refundRequestId && item.status === "approved");
  const payment = paymentFor(state, request?.registrationId);
  const registration = state.registrations.find((item) => item.id === request?.registrationId && !item.deletedAt && (activeRegistration(item) || item.entryStatus === "withdrawn"));
  if (!request || !payment || !registration || payment.status !== "paid" || payment.refundedRegistrationIds?.includes(registration.id)) return { ok: false, code: "REFUND_NOT_READY" };
  const partial = Boolean(payment.orderId);
  const refundAmountPence = partial ? registration.priceActuallyChargedPence : payment.expectedAmountPence;
  const alreadyRefunded = payment.refundedAmountPence ?? 0;
  if (!Number.isInteger(refundAmountPence) || alreadyRefunded + refundAmountPence > payment.expectedAmountPence) return { ok: false, code: "REFUND_CAP_EXCEEDED" };
  payment.refundState = "processing"; payment.updatedAt = iso(at);
  return { ok: true, partial, refundAmountPence, alreadyRefunded, paymentId: payment.id, paymentIntentId: payment.paymentIntentId, registrationId: registration.id, actorType: actor?.actorType ?? "organiser" };
}

export function completeApprovedStripeRefund(state, prepared, refund, at = new Date()) {
  const request = state.refundRequests.find((item) => item.id === prepared.refundRequestId && item.status === "approved");
  const payment = state.payments.find((item) => item.id === prepared.paymentId);
  const registration = state.registrations.find((item) => item.id === prepared.registrationId && !item.deletedAt && (activeRegistration(item) || item.entryStatus === "withdrawn"));
  if (!request || !payment || !registration || payment.status !== "paid" || payment.refundedRegistrationIds?.includes(registration.id)) return { ok: false, code: "REFUND_NOT_READY" };
  if (!refund?.id || !["succeeded", "pending"].includes(refund.status)) return failApprovedStripeRefund(state, prepared, at);
  payment.refundId = refund.id; payment.refundState = refund.status === "succeeded" ? "refunded" : "pending"; payment.updatedAt = iso(at);
  request.status = refund.status === "succeeded" ? "refunded" : "approved";
  if (refund.status === "succeeded") {
    payment.refundedAmountPence = prepared.alreadyRefunded + prepared.refundAmountPence;
    payment.refundedRegistrationIds ??= []; payment.refundedRegistrationIds.push(registration.id);
    payment.status = payment.refundedAmountPence === payment.expectedAmountPence ? "refunded" : "paid";
    payment.refundedAt = iso(at); request.refundedAt = iso(at); request.placeReleasedAt = iso(at);
    const order = state.orders?.find((item) => item.id === payment.orderId); if (order) order.status = payment.status === "refunded" ? "refunded" : "partially_refunded";
    if (registration.entryStatus !== "withdrawn") registration.entryStatus = "place_released";
    registration.placeStatus = "none"; registration.updatedAt = iso(at);
    audit(state, "stripe_refund_completed", registration.id, { amountPence: prepared.refundAmountPence, orderStatus: order?.status ?? null }, at, prepared.actorType);
  }
  return { ok: true, refundState: payment.refundState, placeReleased: registration.placeStatus === "none", registrationId: registration.id };
}

export function failApprovedStripeRefund(state, prepared, at = new Date()) {
  const payment = state.payments.find((item) => item.id === prepared.paymentId);
  if (payment) { payment.refundState = "failed"; payment.updatedAt = iso(at); }
  audit(state, "stripe_refund_failed", prepared.registrationId, {}, at, prepared.actorType);
  return { ok: false, code: "REFUND_FAILED", placeReleased: false };
}

export async function executeApprovedStripeRefund(state, refundRequestId, gateway, actor, at = new Date()) {
  const prepared = prepareApprovedStripeRefund(state, refundRequestId, actor, at);
  if (!prepared.ok) return prepared;
  prepared.refundRequestId = refundRequestId;
  try {
    const refund = prepared.partial
      ? await gateway.createPartialRefund({ paymentIntentId: prepared.paymentIntentId, paymentId: prepared.paymentId, registrationId: prepared.registrationId, amountPence: prepared.refundAmountPence })
      : await gateway.createFullRefund({ paymentIntentId: prepared.paymentIntentId, paymentId: prepared.paymentId });
    return completeApprovedStripeRefund(state, prepared, refund, at);
  } catch {
    return failApprovedStripeRefund(state, prepared, at);
  }
}

export function dueWaitingListReminders(state, at = new Date()) {
  return state.waitingListOffers.filter((offer) => offer.status === "offered" && !offer.reminderSentAt && new Date(offer.reminderAt) <= new Date(at) && new Date(offer.expiresAt) > new Date(at));
}

export async function processScheduledRegistrationWork(state, { email, at = new Date(), actor = { authenticated: true, role: "administrator", actorType: "system" } } = {}) {
  const reminders = beforeRace(state, at) ? dueWaitingListReminders(state, at) : [];
  for (const offer of reminders) {
    const waiting = state.waitingList.find((item) => item.id === offer.waitingListId);
    await email.send({ template: "waiting_list_reminder", intendedRecipientAddress: waiting.email, data: { firstName: waiting.firstName, expiresAt: offer.expiresAt } });
    offer.reminderSentAt = iso(at); audit(state, "waiting_list_reminder_sent", offer.id, {}, at);
  }
  const offers = expireWaitingListOffers(state, actor, at);
  const payments = expireStalePaymentReservations(state, at);
  const reviews = waitingListPaymentReviews(state, at);
  return { ok: true, reminders: reminders.length, expiredOffers: offers.expired, expiredPayments: payments.expired,
    ...(reviews.length ? { paymentReviews: { open: reviews.length, overdue: reviews.filter((item) => item.overdue).length } } : {}),
    availablePlaceReleased: offers.expired > 0 && offers.capacity.remaining > 0 };
}
