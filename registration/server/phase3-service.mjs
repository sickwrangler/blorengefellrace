import crypto from "node:crypto";
import { authorize } from "./auth.mjs";
import { acceptedWaitingListRegistration, acceptWaitingListOffer, authorizePrivateInvitation, cancelWaitingListOffer, beforeRace, communicationAllowed, capacitySummary, createNextWaitingListOffer, createWaitingListOffer, decideRefund, declineWaitingListOffer, hasWaivedEntryFee, inspectPrivateInvitation, issueManagementToken, managementTokenIsExpired, PHASE3_EVENT, publicWaitingListAvailable, registrationEmergencyContact, registrationReference, requestRefund, validateProductionRunner, withdrawRegistration, withdrawWaitingListEntry } from "./phase3-domain.mjs";
import { findPaymentForStripeEvent, beginStripeCheckout, completeApprovedStripeRefund, failApprovedStripeRefund, prepareApprovedStripeRefund, processScheduledRegistrationWork, reconcileStripeEvent, runnerPaymentState } from "./phase3-integrations.mjs";
import { deliverRegistrationCommunication } from "./communications.mjs";
import { OrderRegistrationService, issueDeclarationToken, prepareRegistrationEmailOutboxAttempt } from "./order-service.mjs";
import { reconcileEmailHealth } from "./email-health.mjs";

const hashToken = (value) => crypto.createHash("sha256").update(String(value ?? "")).digest("hex");
const iso = (value = new Date()) => new Date(value).toISOString();
const normalizeEmail = (value) => String(value ?? "").trim().toLowerCase();
const syntheticEmail = /@(example\.(?:com|org|net)|[^@]+\.invalid)$/i;
const activeRegistration = (item) => item && !item.deletedAt && !["cancelled", "place_released", "withdrawn"].includes(item.entryStatus);
const runnerFor = (state, registration) => state.runners.find((item) => item.id === registration?.runnerId);
const paymentFor = (state, registration) => state.payments.find((item) => item.registrationId === registration?.id || item.registrationIds?.includes(registration?.id));
const refundFor = (state, registration) => [...state.refundRequests].reverse().find((item) => item.registrationId === registration?.id);
const WITHDRAWAL_NOTIFICATION_PURPOSES = new Set(["runner_withdrawal_confirmation", "organiser_withdrawal_notification"]);
const LIFECYCLE_NOTIFICATION_PURPOSES = new Set([...WITHDRAWAL_NOTIFICATION_PURPOSES, "transfer_replacement", "transfer_previous_runner"]);
const CHECKABLE_WAITING_LIST_PAYMENTS = new Set(["checkout_pending", "processing", "expired", "failed"]);

function waitingListPaymentWithCheckout(state, registration) {
  if (!activeRegistration(registration) || !acceptedWaitingListRegistration(state, registration.id)) return null;
  const payment = paymentFor(state, registration);
  return payment?.checkoutSessionId && !payment.orderId ? payment : null;
}

function managementAccess(state, token, at = new Date()) {
  const tokenHash = hashToken(token);
  const stored = state.managementTokens.find((item) => item.tokenHash === tokenHash);
  if (!stored) return { ok: false, code: "MANAGEMENT_TOKEN_INVALID" };
  if (stored.invalidatedAt) return { ok: false, code: "MANAGEMENT_TOKEN_EXPIRED" };
  if (managementTokenIsExpired(stored, at)) return { ok: false, code: "MANAGEMENT_TOKEN_EXPIRED" };
  const registration = state.registrations.find((item) => item.id === stored.registrationId && !item.deletedAt);
  return registration ? { ok: true, registration } : { ok: false, code: "MANAGEMENT_ENTRY_UNAVAILABLE" };
}

function unavailable(code, deadline = null) { return { available: false, code, deadline }; }
function available() { return { available: true, code: null, deadline: null }; }

function transferablePlace(registration, payment) {
  return registration.placeStatus === "confirmed" && (hasWaivedEntryFee(registration)
    || (payment?.status === "paid" && !payment.refundedRegistrationIds?.includes(registration.id)));
}

export function managementActionEligibility(state, registration, { at = new Date(), paymentsAvailable = true } = {}) {
  const payment = paymentFor(state, registration);
  const refund = refundFor(state, registration);
  const active = activeRegistration(registration);
  const withdrawn = registration?.entryStatus === "withdrawn";
  const transferCutoff = state.event.transferCutoffUtc ?? state.event.transferRefundCutoffUtc;
  const refundCutoff = state.event.refundCutoffUtc ?? state.event.transferRefundCutoffUtc;
  const raceStart = state.event.raceStartUtc ?? PHASE3_EVENT.raceStartUtc;
  const beforeTransferCutoff = new Date(at) <= new Date(transferCutoff);
  const beforeRefundCutoff = new Date(at) <= new Date(refundCutoff);
  const acceptingPayments = ["PRIVATE_LIVE", "OPEN", "test"].includes(state.registrationState);
  const paymentCanContinue = ["created", "not_configured", "checkout_pending", "failed", "expired", "abandoned"].includes(payment?.status);
  const declarationComplete = (registration.declarationStatus ?? "complete") === "complete";

  let continuePayment = available();
  if (!active) continuePayment = unavailable("ENTRY_INACTIVE");
  else if (hasWaivedEntryFee(registration)) continuePayment = unavailable("ENTRY_FEE_WAIVED");
  else if (!paymentsAvailable) continuePayment = unavailable("PAYMENTS_UNAVAILABLE");
  else if (!acceptingPayments) continuePayment = unavailable("REGISTRATION_NOT_ACCEPTING");
  else if (payment?.status === "paid") continuePayment = unavailable("PAYMENT_ALREADY_COMPLETE");
  else if (payment?.status === "processing") continuePayment = unavailable("PAYMENT_PROCESSING");
  else if (runnerPaymentState(state, registration.id, at).state === "payment_review") continuePayment = unavailable("PAYMENT_REVIEW_REQUIRED");
  else if (payment?.status === "refunded" || refund?.status === "refunded") continuePayment = unavailable("PAYMENT_REFUNDED");
  else if (!paymentCanContinue) continuePayment = unavailable("PAYMENT_NOT_AVAILABLE");

  let signDeclaration = available();
  if (!active) signDeclaration = unavailable("ENTRY_INACTIVE");
  else if (declarationComplete) signDeclaration = unavailable("DECLARATION_COMPLETE");
  else if (registration.placeStatus !== "confirmed") signDeclaration = unavailable("DECLARATION_AFTER_PAYMENT");

  const amend = active ? available() : unavailable("ENTRY_INACTIVE");
  let transfer = available();
  if (!active) transfer = unavailable("ENTRY_INACTIVE");
  else if (!transferablePlace(registration, payment)) transfer = unavailable("TRANSFER_PAYMENT_REQUIRED");
  else if (!beforeTransferCutoff) transfer = unavailable("TRANSFER_CUTOFF_PASSED", transferCutoff);

  let requestRefundAction = available();
  if (!active && !withdrawn) requestRefundAction = unavailable("ENTRY_INACTIVE");
  else if (!beforeRefundCutoff) requestRefundAction = unavailable("REFUND_CUTOFF_PASSED", refundCutoff);
  else if (payment?.status !== "paid") requestRefundAction = unavailable("REFUND_NOT_READY");
  else if (["requested", "approved"].includes(refund?.status)) requestRefundAction = unavailable("REFUND_ALREADY_IN_PROGRESS");
  else if (refund?.status === "refunded") requestRefundAction = unavailable("PAYMENT_REFUNDED");

  let withdraw = available();
  if (withdrawn) withdraw = unavailable("ENTRY_ALREADY_WITHDRAWN");
  else if (!active) withdraw = unavailable("ENTRY_INACTIVE");
  else if (new Date(at) >= new Date(raceStart)) withdraw = unavailable("WITHDRAWAL_RACE_STARTED", raceStart);
  else if ((!hasWaivedEntryFee(registration) && (payment?.status !== "paid" || payment.refundedRegistrationIds?.includes(registration.id))) ||
    registration.placeStatus !== "confirmed") withdraw = unavailable("WITHDRAWAL_CONFIRMED_ENTRY_REQUIRED");

  return { continuePayment, signDeclaration, amend, transfer, requestRefund: requestRefundAction, withdraw };
}

function managementView(state, registration, at = new Date(), { paymentsAvailable = true } = {}) {
  const runner = runnerFor(state, registration);
  const payment = paymentFor(state, registration);
  const refund = refundFor(state, registration);
  const paymentState = runnerPaymentState(state, registration.id, at);
  const emergency = registrationEmergencyContact(state, registration, runner);
  const stateName = refund?.status === "requested" ? "refund_requested" : refund?.status === "approved" ? "refund_approved" : refund?.status === "rejected" ? "refund_rejected" : refund?.status === "refunded" ? "refunded" : paymentState.state;
  const labels = { refund_requested: "Refund requested", refund_approved: "Refund approved", refund_rejected: "Refund request not approved", refunded: "Refund completed" };
  const actions = managementActionEligibility(state, registration, { at, paymentsAvailable });
  return {
    ok: true,
    registration: {
      reference: registrationReference(registration, state.environment),
      runner: {
        firstName: runner.firstName, lastName: runner.lastName, email: runner.email, phone: runner.phone,
        addressLine1: runner.addressLine1, addressLine2: runner.addressLine2, city: runner.city, postcode: runner.postcode,
        dateOfBirth: runner.dateOfBirth, raceCategory: runner.raceCategory ?? runner.genderCategory,
        club: runner.club, wfraMember: runner.wfraMember === true
      },
      emergencyContact: { name: emergency?.name ?? "", phone: emergency?.phone ?? "" },
      entryStatus: registration.entryStatus, placeStatus: registration.placeStatus,
      withdrawal: registration.entryStatus === "withdrawn" ? { withdrawnAt: registration.withdrawnAt ?? registration.updatedAt ?? null } : null,
      declaration: { status: registration.declarationStatus ?? "complete", completionMethod: registration.declarationCompletionMethod ?? "digital_during_entry", clearedToStart: (registration.declarationStatus ?? "complete") === "complete" && registration.placeStatus === "confirmed" },
      payment: { state: stateName, label: labels[stateName] ?? paymentState.label, canContinue: actions.continuePayment.available },
      actions,
      policy: {
        transferCutoffUtc: state.event.transferCutoffUtc ?? state.event.transferRefundCutoffUtc,
        refundCutoffUtc: state.event.refundCutoffUtc ?? state.event.transferRefundCutoffUtc,
        raceStartUtc: state.event.raceStartUtc ?? PHASE3_EVENT.raceStartUtc
      },
      amendmentEligible: actions.amend.available,
      transferEligible: actions.transfer.available,
      refundEligible: actions.requestRefund.available,
      raceNumber: registration.raceNumber ?? null
    }
  };
}

function prepareWithdrawal(state, registrationId, actor, at, { organiserEmail, publicBaseUrl, reason = null } = {}) {
  const result = withdrawRegistration(state, registrationId, actor, at, { reason });
  if (!result.ok) return result;
  const registration = result.registration;
  const runner = runnerFor(state, registration);
  const totals = capacitySummary(state);
  const data = {
    runnerName: `${runner.firstName} ${runner.lastName}`,
    entryReference: registrationReference(registration, state.environment),
    raceNumber: registration.raceNumber ?? null,
    withdrawnAt: registration.withdrawnAt,
    confirmedCount: totals.confirmed,
    availableCapacity: totals.remaining,
    waitingCount: totals.waiting,
    organiserDashboardUrl: `${publicBaseUrl}/registration/dashboard.html`
  };
  const runnerAttempt = prepareRegistrationEmailOutboxAttempt(state, {
    registrationId: registration.id,
    purpose: "runner_withdrawal_confirmation",
    idempotencyKey: `registration:${registration.id}:withdrawn:runner:${registration.withdrawnAt}`,
    message: { registrationId: registration.id, template: "runner_withdrawn", intendedRecipientAddress: runner.email, data }
  }, at);
  const organiserAttempt = organiserEmail ? prepareRegistrationEmailOutboxAttempt(state, {
    registrationId: registration.id,
    purpose: "organiser_withdrawal_notification",
    idempotencyKey: `registration:${registration.id}:withdrawn:organiser:${registration.withdrawnAt}`,
    message: { registrationId: registration.id, template: "organiser_runner_withdrawn", intendedRecipientAddress: organiserEmail, data }
  }, at) : null;
  return {
    ok: true,
    duplicate: result.duplicate,
    registrationId: registration.id,
    outboxAttempts: [runnerAttempt, organiserAttempt].filter(Boolean).map(({ id, status }) => ({ id, status })),
    organiserNotificationConfigured: Boolean(organiserAttempt)
  };
}

function prepareWaitingListOfferDelivery(state, result, publicBaseUrl, at) {
  const waiting = state.waitingList.find((item) => item.id === result.offer.waitingListId);
  const attempt = prepareRegistrationEmailOutboxAttempt(state, {
    waitingListId: waiting.id,
    waitingListOfferId: result.offer.id,
    waitingListInvitationId: result.offer.invitationId,
    purpose: "waiting_list_offer",
    idempotencyKey: `waiting-list:${result.offer.id}:offered`,
    message: { waitingListId: waiting.id, template: "waiting_list_offer", intendedRecipientAddress: waiting.email, data: { runnerName: `${waiting.firstName} ${waiting.lastName}`, expiresAt: result.offer.expiresAt, secureUrl: `${publicBaseUrl}/registration/?invite=${encodeURIComponent(result.token)}&offer=1` } }
  }, at);
  return { ok: true, offer: { id: result.offer.id, status: result.offer.status, expiresAt: result.offer.expiresAt }, outboxAttemptId: attempt.id };
}

export class Phase3IntegrationService {
  constructor({ repository, stripeGateway = null, emailAdapter, publicBaseUrl = "", organiserEmail = null, orderConfiguration = {}, environment = "development" }) {
    this.repository = repository;
    this.stripeGateway = stripeGateway;
    this.emailAdapter = emailAdapter;
    this.environment = environment;
    this.publicBaseUrl = String(publicBaseUrl ?? "").replace(/\/$/, "");
    this.organiserEmail = normalizeEmail(organiserEmail) || null;
    this.orders = new OrderRegistrationService({ repository, stripeGateway, emailAdapter, publicBaseUrl, ...orderConfiguration });
  }

  managementUrl(token) { return `${this.publicBaseUrl}/registration/manage.html#token=${encodeURIComponent(token)}`; }
  communicate(state, message, key, at = new Date()) { return deliverRegistrationCommunication(state, this.emailAdapter, message, { idempotencyKey: key, at }); }

  integrationStatus() {
    return { ok: true, environment: this.environment, stripe: this.stripeGateway?.mode ?? "disabled", paymentsAvailable: Boolean(this.stripeGateway), email: this.emailAdapter?.kind ?? "disabled", externalEmailAvailable: this.emailAdapter?.externalDelivery === true || this.emailAdapter?.kind === "acs-controlled-development" };
  }

  checkout(managementToken, at = new Date()) {
    if (!this.stripeGateway) return Promise.resolve({ ok: false, code: "PAYMENTS_UNAVAILABLE" });
    return this.repository.transaction(async (state) => {
      const accepting = (["local", "development"].includes(state.environment) && (state.registrationState === "test" || ["PRIVATE_LIVE", "OPEN"].includes(state.registrationState))) || (state.environment === "production" && ["PRIVATE_LIVE", "OPEN"].includes(state.registrationState));
      if (!accepting || !beforeRace(state, at)) return { ok: false, code: "REGISTRATION_NOT_ACCEPTING" };
      const access = managementAccess(state, managementToken, at);
      if (!access.ok) return access;
      if (!activeRegistration(access.registration)) return { ok: false, code: "ENTRY_INACTIVE" };
      return beginStripeCheckout(state, access.registration.id, this.stripeGateway, { successUrl: `${this.publicBaseUrl}/registration/payment-return.html`, cancelUrl: `${this.publicBaseUrl}/registration/payment-return.html?cancelled=1`, at });
    });
  }

  async paymentStatus(managementToken, at = new Date()) {
    const state = await this.repository.read(); const access = managementAccess(state, managementToken, at);
    if (!access.ok) return access;
    const view = managementView(state, access.registration, at, { paymentsAvailable: Boolean(this.stripeGateway) });
    const waitingListPayment = waitingListPaymentWithCheckout(state, access.registration);
    const canCheckWaitingListPayment = Boolean(this.stripeGateway?.retrieveCheckoutSession)
      && CHECKABLE_WAITING_LIST_PAYMENTS.has(waitingListPayment?.status);
    return { ...runnerPaymentState(state, access.registration.id, at), state: view.registration.payment.state, label: view.registration.payment.label, canCheckWaitingListPayment };
  }

  async managementEntry(managementToken, at = new Date()) {
    const state = await this.repository.read(); const access = managementAccess(state, managementToken, at);
    return access.ok ? managementView(state, access.registration, at, { paymentsAvailable: Boolean(this.stripeGateway) }) : access;
  }

  async recoverManagementLink(emailAddress, at = new Date()) {
    const email = normalizeEmail(emailAddress);
    const generic = { ok: true, message: "If an eligible entry matches, a secure link will be sent." };
    try { await this.repository.transaction(async (state) => {
      if (!beforeRace(state, at)) return generic;
      state.managementRecoveryAttempts ??= [];
      const emailHash = hashToken(email);
      const recent = state.managementRecoveryAttempts.filter((item) => item.emailHash === emailHash && new Date(item.requestedAt) > new Date(new Date(at).getTime() - 60 * 60_000));
      state.managementRecoveryAttempts = state.managementRecoveryAttempts.filter((item) => new Date(item.requestedAt) > new Date(new Date(at).getTime() - 24 * 60 * 60_000));
      state.managementRecoveryAttempts.push({ emailHash, requestedAt: iso(at) });
      if (recent.length >= 3 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return generic;
      const matches = state.registrations.filter((registration) => activeRegistration(registration) && normalizeEmail(runnerFor(state, registration)?.email) === email);
      for (const registration of matches) {
        const runner = runnerFor(state, registration);
        const issued = issueManagementToken(state, registration.id, { actorType: "system", id: "management-recovery" }, at);
        const tokenId = state.managementTokens.find((item) => item.registrationId === registration.id && !item.invalidatedAt)?.id;
        const delivery = await this.communicate(state, { registrationId: registration.id, template: "management_link", intendedRecipientAddress: runner.email, data: { runnerName: `${runner.firstName} ${runner.lastName}`, secureUrl: this.managementUrl(issued.token), managementExpiresAt: issued.expiresAt, managementRecoveryUrl: `${this.publicBaseUrl}/registration/manage.html`, transferDeadline: state.event.transferCutoffUtc ?? state.event.transferRefundCutoffUtc } }, `registration:${registration.id}:management-recovery:${tokenId}`, at);
        if (["failed", "disabled"].includes(delivery.receipt?.delivery)) return { ok: false, code: "MANAGEMENT_LINK_DELIVERY_FAILED" };
      }
      return generic;
    }); return generic; } catch { return generic; }
  }

  amend(managementToken, changes, at = new Date()) {
    return this.repository.transaction(async (state) => {
      const access = managementAccess(state, managementToken, at);
      if (!access.ok) return access;
      const registration = access.registration;
      if (!activeRegistration(registration)) return { ok: false, code: "ENTRY_INACTIVE" };
      const runner = runnerFor(state, registration); const changedFields = [];
      const emergencyName = changes.emergencyContactName === undefined ? undefined : String(changes.emergencyContactName).trim();
      const emergencyPhone = changes.emergencyContactPhone === undefined ? undefined : String(changes.emergencyContactPhone).trim();
      const errors = {};
      if (emergencyName !== undefined && !emergencyName) errors.emergencyContactName = "Enter an emergency contact name.";
      if (emergencyPhone !== undefined && !emergencyPhone) errors.emergencyContactPhone = "Enter an emergency contact phone number.";
      if (Object.keys(errors).length) return { ok: false, code: "VALIDATION_ERROR", errors };
      const allowed = ["phone", "addressLine1", "addressLine2", "city", "postcode", "raceCategory", "genderCategory", "club", "wfraMember", "wfraMembershipNumber"];
      for (const field of allowed) if (changes[field] !== undefined && changes[field] !== runner[field]) { runner[field] = typeof changes[field] === "string" ? changes[field].trim() : changes[field]; changedFields.push(field); }
      if (emergencyName !== undefined || emergencyPhone !== undefined) {
        const existing = registrationEmergencyContact(state, registration, runner);
        const name = emergencyName ?? existing?.name ?? "";
        const phone = emergencyPhone ?? existing?.phone ?? "";
        if (name !== (existing?.name ?? "")) changedFields.push("emergencyContactName");
        if (phone !== (existing?.phone ?? "")) changedFields.push("emergencyContactPhone");
        if (changedFields.includes("emergencyContactName") || changedFields.includes("emergencyContactPhone")) {
          state.emergencyContacts ??= [];
          const stored = state.emergencyContacts.find((item) => item.registrationId === registration.id);
          if (stored) Object.assign(stored, { name, phone });
          else state.emergencyContacts.push({ id: `emergency_${crypto.randomUUID()}`, registrationId: registration.id, name, phone, deleteAfterEvent: true });
        }
      }
      if (runner.wfraMember !== true) runner.wfraMembershipNumber = null;
      registration.updatedAt = iso(at);
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at), actorType: "runner", actorId: null, action: "runner_details_amended", subjectId: registration.id, before: null, after: { fields: changedFields }, environment: state.environment });
      return managementView(state, registration, at, { paymentsAvailable: Boolean(this.stripeGateway) });
    });
  }

  async withdraw(managementToken, at = new Date()) {
    const prepared = await this.repository.transaction((state) => {
      const access = managementAccess(state, managementToken, at);
      if (!access.ok) return access;
      return this.prepareWithdrawalResponse(state, access.registration.id, { actorType: "runner" }, at);
    });
    return this.finishLifecycleOperation(prepared, at);
  }

  prepareWithdrawalResponse(state, registrationId, actor, at, reason) {
    const prepared = prepareWithdrawal(state, registrationId, actor, at, {
      organiserEmail: this.organiserEmail, publicBaseUrl: this.publicBaseUrl, reason
    });
    if (!prepared.ok) return prepared;
    const registration = state.registrations.find((item) => item.id === registrationId);
    return { ...prepared, ...managementView(state, registration, at, { paymentsAvailable: Boolean(this.stripeGateway) }) };
  }

  async finishLifecycleOperation(prepared, at) {
    if (!prepared.ok) return prepared;
    const { outboxAttempts, replacementNotificationQueued, ...result } = prepared;
    const respond = (states) => ({
      ...result,
      committed: true,
      notificationDeliveryFailed: states.includes("failed"),
      notificationDelivery: states.includes("unverified") ? "unverified" : states.includes("failed") ? "failed"
        : states.includes("pending") ? "pending" : states.includes("queued") ? "queued" : "sent",
      ...(replacementNotificationQueued ? { replacementNotification: states[0] } : {})
    });
    // Production responses end at the commit. The scheduler claims the durable jobs.
    // Development retains immediate delivery to its controlled or captured mail adapter.
    if (this.environment === "production") {
      return respond(outboxAttempts.map(({ status }) =>
        ({ prepared: "queued", sent: "sent", sending: "unverified" })[status] ?? "failed"));
    }

    const states = [];
    for (const { id: attemptId } of outboxAttempts) {
      try {
        const delivery = await this.orders.deliverPreparedOutboxAttempt(attemptId, at);
        states.push(!delivery.ok || delivery.permanentFailure || delivery.superseded ? "failed"
          : delivery.inProgress || delivery.retryNotDue ? "pending" : "sent");
      } catch {
        // Storage may have failed after the business operation committed or after ACS accepted the email.
        states.push("unverified");
      }
    }
    return respond(states);
  }

  async organiserWithdraw(actor, registrationId, { reason = null, expectedEmail = null, expectedRunnerId = null } = {}, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    if (String(reason ?? "").trim().length > 250) return { ok: false, code: "WITHDRAWAL_REASON_TOO_LONG" };
    const prepared = await this.repository.transaction((state) => {
      const registration = state.registrations.find((item) => item.id === registrationId && !item.deletedAt);
      if ((expectedRunnerId !== null && registration?.runnerId !== expectedRunnerId) ||
        (expectedEmail !== null && (!registration || !normalizeEmail(expectedEmail) ||
          normalizeEmail(runnerFor(state, registration)?.email) !== normalizeEmail(expectedEmail)))) {
        return { ok: false, code: "WITHDRAWAL_ENTRY_MISMATCH" };
      }
      return this.prepareWithdrawalResponse(state, registrationId, actor, at, reason);
    });
    return this.finishLifecycleOperation(prepared, at);
  }

  async transferRegistration({ managementToken = null, registrationId = null, input, actor, allowCutoffOverride = false }, at = new Date()) {
    const selfService = actor.actorType === "runner";
    input ??= {};
    const prepared = await this.repository.transaction((state) => {
      const access = selfService ? managementAccess(state, managementToken, at) : null;
      if (selfService && !access.ok) return access;
      const registration = selfService ? access.registration : state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
      if (!registration || !activeRegistration(registration)) return { ok: false, code: selfService ? "ENTRY_INACTIVE" : "NOT_FOUND" };
      if (!selfService && input.expectedRunnerId !== undefined && input.expectedRunnerId !== registration.runnerId) {
        return { ok: false, code: "TRANSFER_ENTRY_CHANGED" };
      }
      const payment = paymentFor(state, registration);
      if (!transferablePlace(registration, payment)) return { ok: false, code: "TRANSFER_PAYMENT_REQUIRED" };
      const transferCutoff = state.event.transferCutoffUtc ?? state.event.transferRefundCutoffUtc;
      const afterCutoff = new Date(at) > new Date(transferCutoff);
      if (afterCutoff && !allowCutoffOverride) return { ok: false, code: selfService ? "TRANSFER_CUTOFF_PASSED" : "ORGANISER_OVERRIDE_REQUIRED" };
      if (this.emailAdapter?.kind === "disabled") return { ok: false, code: "TRANSFER_DELIVERY_FAILED" };
      if ((state.emailOutbox ?? []).some((attempt) => attempt.registrationId === registration.id &&
        attempt.purpose === "transfer_replacement" && attempt.status === "sending")) {
        return { ok: false, code: "TRANSFER_NOTIFICATION_IN_PROGRESS" };
      }
      const next = input.runner ?? {};
      const errors = validateProductionRunner(next, { raceDate: state.event.raceDate, under18EntriesEnabled: state.event.under18EntriesEnabled !== false });
      if (["local", "development"].includes(state.environment) && !syntheticEmail.test(normalizeEmail(next.email))) errors.email = "Use synthetic information only in development.";
      if (Object.keys(errors).length) return { ok: false, code: "VALIDATION_ERROR", errors };
      if (state.registrations.some((item) => item.id !== registration.id && activeRegistration(item) && ["payment_reserved", "confirmed"].includes(item.placeStatus) && normalizeEmail(runnerFor(state, item)?.email) === normalizeEmail(next.email))) return { ok: false, code: "DUPLICATE_ACTIVE_ENTRY" };
      const previous = runnerFor(state, registration);
      const runner = { ...next, id: `runner_${crypto.randomUUID()}`, email: normalizeEmail(next.email), firstName: String(next.firstName).trim(), lastName: String(next.lastName).trim(), wfraMembershipNumber: next.wfraMember === true ? String(next.wfraMembershipNumber ?? "").trim() || null : null, wfraMembershipVerified: false, wfraDiscountApplied: false, transferredAt: iso(at) };
      state.runners.push(runner); registration.runnerId = runner.id; registration.updatedAt = iso(at);
      registration.declarationStatus = "pending"; registration.declarationCompletionMethod = null;
      registration.declarationInitialSentAt = null;
      registration.declarationReminderSentAt = null;
      for (const priorDeclaration of (state.declarations ?? []).filter((item) => item.registrationId === registration.id && !item.revokedAt)) priorDeclaration.revokedAt = iso(at);
      for (const consent of state.consents.filter((item) => item.registrationId === registration.id && item.declaration)) {
        state.declarations ??= []; state.declarations.push({ ...consent.declaration, id: `declaration_${crypto.randomUUID()}`, registrationId: registration.id, runnerId: previous.id, completionMethod: "digital_during_entry", revokedAt: iso(at), revocationReason: "entry_transferred" }); consent.declaration = null;
      }
      for (const token of (state.declarationTokens ?? []).filter((item) => item.registrationId === registration.id && !item.revokedAt)) { token.revokedAt = iso(at); token.revokedReason = "entry_transferred"; }
      const emergency = state.emergencyContacts.find((item) => item.registrationId === registration.id);
      if (emergency) { emergency.name = String(next.emergencyContactName).trim(); emergency.phone = String(next.emergencyContactPhone).trim(); }
      else state.emergencyContacts.push({ id: `emergency_${crypto.randomUUID()}`, registrationId: registration.id, name: String(next.emergencyContactName).trim(), phone: String(next.emergencyContactPhone).trim(), deleteAfterEvent: true });
      const issued = issueManagementToken(state, registration.id, actor, at);
      const declarationToken = issueDeclarationToken(state, registration.id, at);
      const action = selfService ? "entry_transferred" : "organiser_entry_transferred";
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at), actorType: actor.actorType, actorId: actor.id ?? null, action, subjectId: registration.id, before: { runnerId: previous.id }, after: { runnerId: runner.id, declarationStatus: "pending", cutoffOverride: Boolean(afterCutoff && allowCutoffOverride) }, environment: state.environment });
      const replacement = prepareRegistrationEmailOutboxAttempt(state, {
        registrationId: registration.id,
        purpose: "transfer_replacement",
        idempotencyKey: `registration:${registration.id}:transfer-new:${issued.tokenId}`,
        managementTokenId: issued.tokenId,
        declarationTokenId: state.declarationTokens.at(-1).id,
        message: { registrationId: registration.id, template: "entry_transferred", intendedRecipientAddress: runner.email, data: {
          runnerName: `${runner.firstName} ${runner.lastName}`,
          managementUrl: this.managementUrl(issued.token), managementExpiresAt: issued.expiresAt,
          managementRecoveryUrl: `${this.publicBaseUrl}/registration/manage.html`, transferDeadline: transferCutoff,
          secureUrl: this.orders.declarationUrl(declarationToken, issued.token), status: "Declaration required before race day"
        } }
      }, at);
      const previousNotification = prepareRegistrationEmailOutboxAttempt(state, {
        registrationId: registration.id, purpose: "transfer_previous_runner",
        idempotencyKey: `registration:${registration.id}:transfer-old:${runner.id}`,
        message: { registrationId: registration.id, template: "entry_transferred_previous_runner", intendedRecipientAddress: previous.email, data: {} }
      }, at);
      return {
        ...managementView(state, registration, at, { paymentsAvailable: Boolean(this.stripeGateway) }),
        replacementNotificationQueued: true,
        outboxAttempts: [replacement, previousNotification].map(({ id, status }) => ({ id, status }))
      };
    });
    return this.finishLifecycleOperation(prepared, at);
  }

  transfer(managementToken, input, at = new Date()) {
    return this.transferRegistration({ managementToken, input, actor: { actorType: "runner", id: null } }, at);
  }

  organiserTransfer(actor, registrationId, input, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.transferRegistration({ registrationId, input, actor, allowCutoffOverride: input?.overrideCutoff === true }, at);
  }

  resendManagementLink(actor, registrationId, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction(async (state) => {
      if (!beforeRace(state, at)) return { ok: false, code: "AFTER_RACE" };
      const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item)); const runner = runnerFor(state, registration);
      if (!registration || !runner) return { ok: false, code: "NOT_FOUND" };
      const issued = issueManagementToken(state, registration.id, actor, at);
      const delivery = await this.communicate(state, { registrationId, template: "management_link", intendedRecipientAddress: runner.email, data: { runnerName: `${runner.firstName} ${runner.lastName}`, secureUrl: this.managementUrl(issued.token), managementExpiresAt: issued.expiresAt, managementRecoveryUrl: `${this.publicBaseUrl}/registration/manage.html`, transferDeadline: state.event.transferCutoffUtc ?? state.event.transferRefundCutoffUtc } }, `registration:${registration.id}:management-organiser:${registration.updatedAt}:${state.managementTokens.at(-1).id}`, at);
      if (["failed", "disabled"].includes(delivery.receipt?.delivery)) return { ok: false, code: "MANAGEMENT_LINK_DELIVERY_FAILED" };
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at), actorType: actor.actorType ?? "organiser", actorId: actor.id ?? null, action: "management_link_resent", subjectId: registration.id, before: null, after: {}, environment: state.environment });
      return { ok: true };
    });
  }

  revokeManagementLink(actor, registrationId, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction((state) => {
      const registration = state.registrations.find((item) => item.id === registrationId && !item.deletedAt);
      if (!registration) return { ok: false, code: "NOT_FOUND" };
      let revoked = 0;
      for (const token of state.managementTokens.filter((item) => item.registrationId === registration.id && !item.invalidatedAt)) { token.invalidatedAt = iso(at); revoked += 1; }
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at), actorType: actor.actorType ?? "organiser", actorId: actor.id ?? null, action: "management_token_revoked", subjectId: registration.id, before: null, after: { revoked }, environment: state.environment });
      return { ok: true, revoked };
    });
  }

  requestRefund(managementToken, at = new Date()) {
    return this.repository.transaction(async (state) => {
      const access = managementAccess(state, managementToken, at);
      if (!access.ok) return access;
      const registration = access.registration;
      if (!activeRegistration(registration) && registration.entryStatus !== "withdrawn") return { ok: false, code: "ENTRY_INACTIVE" };
      const payment = paymentFor(state, registration);
      if (payment?.status !== "paid") return { ok: false, code: "REFUND_NOT_READY" };
      const existing = state.refundRequests.find((item) => item.registrationId === registration.id && ["requested", "approved"].includes(item.status));
      if (existing) return { ok: true, duplicate: true, request: { id: existing.id, status: existing.status, requestedAt: existing.requestedAt } };
      const result = requestRefund(state, registration.id, { actorType: "runner" }, at); const runner = runnerFor(state, registration);
      if (result.ok) await this.communicate(state, { registrationId: registration.id, template: "refund_requested", intendedRecipientAddress: runner.email, data: { runnerName: `${runner.firstName} ${runner.lastName}` } }, `refund:${result.request.id}:requested`, at);
      return result.ok ? { ok: true, request: { id: result.request.id, status: result.request.status, requestedAt: result.request.requestedAt } } : result;
    });
  }

  requestProviderProofRefund(actor, registrationId, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction((state) => {
      const closedProductionProof = state.environment === "production"
        && state.registrationState === "CLOSED"
        && (state.phase3RegistrationState ?? "CLOSED") === "CLOSED"
        && this.stripeGateway?.mode === "live"
        && this.emailAdapter?.externalDelivery !== true
        && state.event.under18EntriesEnabled === false;
      if (!closedProductionProof) return { ok: false, code: "PROVIDER_PROOF_UNAVAILABLE" };
      const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
      const order = state.orders?.find((item) => item.providerProof === true && item.registrationIds?.includes(registrationId));
      const payment = paymentFor(state, registration);
      const exactProof = registration && order
        && (state.orders ?? []).filter((item) => item.providerProof === true).length === 1
        && order.registrationIds.length === 1
        && order.totalPence === 600
        && registration.priceActuallyChargedPence === 600
        && payment?.status === "paid"
        && payment.providerMode === "live"
        && payment.currency === "gbp"
        && payment.expectedAmountPence === 600
        && payment.actualPaidAmountPence === 600
        && !payment.refundedRegistrationIds?.includes(registrationId);
      if (!exactProof) return { ok: false, code: "PROVIDER_PROOF_REQUIREMENTS" };
      const existing = state.refundRequests.find((item) => item.registrationId === registrationId && ["requested", "approved"].includes(item.status));
      if (existing) return { ok: true, duplicate: true, request: { id: existing.id, status: existing.status, requestedAt: existing.requestedAt } };
      const result = requestRefund(state, registrationId, actor, at);
      return result.ok ? { ok: true, request: { id: result.request.id, status: result.request.status, requestedAt: result.request.requestedAt } } : result;
    });
  }

  decideRefund(actor, refundRequestId, decision, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction(async (state) => {
      const result = decideRefund(state, refundRequestId, decision, actor, at);
      const registration = state.registrations.find((item) => item.id === result.request?.registrationId); const runner = runnerFor(state, registration);
      if (result.ok && runner && decision === "rejected") await this.communicate(state, { registrationId: registration.id, template: "refund_rejected", intendedRecipientAddress: runner.email, data: { runnerName: `${runner.firstName} ${runner.lastName}` } }, `refund:${refundRequestId}:${decision}`, at);
      return result;
    });
  }

  async webhook(rawBody, signature, at = new Date()) {
    if (!this.stripeGateway) return Promise.resolve({ ok: false, code: "INTEGRATION_NOT_CONFIGURED" });
    let event; try { event = this.stripeGateway.verifyWebhook(rawBody, signature); } catch { return Promise.resolve({ ok: false, code: "INVALID_WEBHOOK_SIGNATURE" }); }
    if (event?.data?.object?.metadata?.orderId) return this.orders.webhook(event, at);
    const providerPaymentIntent = event?.data?.object?.payment_intent?.id ?? event?.data?.object?.payment_intent;
    const sessionId = event?.type?.startsWith("checkout.session.") && event.data?.object?.id;
    if (providerPaymentIntent || sessionId) {
      const snapshot = await this.repository.read();
      if (snapshot.payments.some((item) => item.orderId && ((providerPaymentIntent && item.paymentIntentId === providerPaymentIntent) || (sessionId && item.checkoutSessionId === sessionId)))) return this.orders.webhook(event, at);
    }
    return this.reconcileSinglePayment(event, at);
  }

  async reconcileSinglePayment(event, at, { expectedPayment = null, actor = null } = {}) {
    const prepared = await this.repository.transaction((state) => {
      if (expectedPayment) {
        const registration = state.registrations.find((item) => item.id === expectedPayment.registrationId && activeRegistration(item));
        const current = registration && paymentFor(state, registration);
        if (!registration || !current || current.id !== expectedPayment.id || current.checkoutSessionId !== expectedPayment.checkoutSessionId || current.expectedAmountPence !== expectedPayment.expectedAmountPence || current.currency !== expectedPayment.currency || current.status === "refunded") {
          return { ok: false, code: "PAYMENT_REVIEW_CHANGED" };
        }
      }
      const result = reconcileStripeEvent(state, event, { at });
      if (!result.ok) return result;
      if (result.duplicate) {
        const attempt = state.emailOutbox?.find((item) => item.sourceEventId === event.id && ["prepared", "failed"].includes(item.status));
        return attempt ? { ...result, attemptId: attempt.id } : result;
      }
      const object = event.data.object;
      const { payment } = findPaymentForStripeEvent(state, object);
      const registration = state.registrations.find((item) => item.id === payment?.registrationId);
      const runner = runnerFor(state, registration);
      if (expectedPayment) state.auditEvents.push({
        id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at),
        action: actor.actorType === "runner" ? "stripe_payment_checked_by_runner" : "stripe_payment_checked_by_organiser",
        subjectId: registration.id, actorType: actor.actorType, actorId: actor.id ?? null,
        environment: state.environment, before: null, after: { paymentStatus: result.paymentStatus }
      });
      const template = event.type === "refund.failed" ? null : result.paymentStatus === "paid" ? "entry_confirmed" : result.paymentStatus === "failed" ? "payment_unsuccessful" : result.paymentStatus === "refunded" ? "refund_completed" : null;
      if (!template || !runner) return result;
      if (!communicationAllowed(state, template, at)) return { ...result, entryMail: "after_race" };

      const data = { runnerName: `${runner.firstName} ${runner.lastName}` };
      let managementTokenId = null;
      if (template === "entry_confirmed") {
        const previousConfirmation = state.communications?.some((receipt) => receipt.registrationId === registration.id && receipt.template === template && receipt.delivery === "sent");
        if (previousConfirmation) return result;
        const management = issueManagementToken(state, registration.id, { actorType: "system" }, at, { replaceExisting: false });
        managementTokenId = management.tokenId;
        Object.assign(data, {
          entryReference: registrationReference(registration, state.environment),
          raceDate: state.event.raceDate,
          managementUrl: this.managementUrl(management.token),
          managementExpiresAt: management.expiresAt,
          managementRecoveryUrl: `${this.publicBaseUrl}/registration/manage.html`,
          raceInfoUrl: `${this.publicBaseUrl}/info.html`
        });
      }
      const attempt = prepareRegistrationEmailOutboxAttempt(state, {
        registrationId: registration.id, sourceEventId: event.id, managementTokenId,
        purpose: template === "entry_confirmed" ? "initial_confirmation" : template,
        idempotencyKey: template === "entry_confirmed" ? `registration:${registration.id}:paid-confirmation` : `stripe-event:${event.id}:${template}`,
        message: { registrationId: registration.id, template, intendedRecipientAddress: runner.email, data }
      }, at);
      return { ...result, attemptId: attempt.id };
    });
    if (!prepared.attemptId) return prepared;
    const delivery = await this.orders.deliverPreparedOutboxAttempt(prepared.attemptId, at);
    const { attemptId, ...result } = prepared;
    return { ...result, emailDeliveryFailed: !delivery.ok };
  }

  async checkWaitingListPayment(actor, registrationId, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    const state = await this.repository.read();
    const registration = state.registrations.find((item) => item.id === registrationId);
    const result = await this.#verifyWaitingListPayment(state, registration, actor, at);
    await this.recordWaitingListReviewCheck(registrationId, result, actor, at);
    return result;
  }

  async recordWaitingListReviewCheck(registrationId, result, actor, at) {
    return this.repository.transaction((state) => {
      const payment = state.payments.find((item) => item.registrationId === registrationId);
      if (!payment?.reservationReview) return { ok: true };
      const code = result.manualReview ? "PAYMENT_REVIEW_REQUIRED" : result.ok ? "PAYMENT_CONFIRMED" : result.code;
      Object.assign(payment.reservationReview, { lastCheckedAt: iso(at), lastCheckCode: code });
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at),
        action: "waiting_list_payment_review_checked", subjectId: registrationId,
        actorType: actor.actorType, actorId: actor.id ?? null, environment: state.environment,
        before: null, after: { code } });
      return { ok: true };
    });
  }

  async checkOwnWaitingListPayment(managementToken, at = new Date()) {
    const state = await this.repository.read();
    const access = managementAccess(state, managementToken, at);
    if (!access.ok) return access;
    const actor = { actorType: "runner" };
    const result = await this.#verifyWaitingListPayment(state, access.registration, actor, at);
    await this.recordWaitingListReviewCheck(access.registration.id, result, actor, at);
    return result;
  }

  async #verifyWaitingListPayment(state, registration, actor, at) {
    if (!this.stripeGateway?.retrieveCheckoutSession) return { ok: false, code: "PAYMENTS_UNAVAILABLE" };
    const payment = waitingListPaymentWithCheckout(state, registration);
    if (!payment) return { ok: false, code: "PAYMENT_REVIEW_UNAVAILABLE" };
    if (payment.status === "paid" && registration.placeStatus === "confirmed") return { ok: true, duplicate: true, paymentStatus: "paid", placeStatus: "confirmed" };
    if (!CHECKABLE_WAITING_LIST_PAYMENTS.has(payment.status)) return { ok: false, code: "PAYMENT_REVIEW_UNAVAILABLE" };

    let session;
    try { session = await this.stripeGateway.retrieveCheckoutSession(payment.checkoutSessionId); }
    catch { return { ok: false, code: "PAYMENTS_UNAVAILABLE" }; }
    if (session?.id !== payment.checkoutSessionId || session.mode !== "payment" || session.livemode !== (state.environment === "production") ||
        session.metadata?.registrationId !== registration.id || session.metadata?.paymentId !== payment.id ||
        session.amount_total !== payment.expectedAmountPence || session.currency !== payment.currency) {
      return { ok: false, code: "PAYMENT_MISMATCH" };
    }
    const intent = session.payment_intent;
    const charge = intent?.latest_charge;
    if (session.status !== "complete" || session.payment_status !== "paid" || intent?.status !== "succeeded") {
      return { ok: false, code: "PAYMENT_NOT_CONFIRMED" };
    }
    if (!intent.id || !charge?.id || charge.refunded || charge.status !== "succeeded" || !charge.captured || charge.disputed || charge.amount_refunded !== 0 ||
        charge.amount_captured !== session.amount_total || charge.currency !== session.currency ||
        intent.amount_received !== session.amount_total || intent.currency !== session.currency) {
      return { ok: false, code: "PAYMENT_REVIEW_REQUIRED" };
    }
    return this.reconcileSinglePayment({
      id: `stripe-checkout-review:${session.id}`, type: "checkout.session.completed", data: { object: session }
    }, at, { expectedPayment: payment, actor });
  }

  async refund(actor, refundRequestId, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    if (!this.stripeGateway) return Promise.resolve({ ok: false, code: "PAYMENTS_UNAVAILABLE" });
    const prepared = await this.repository.transaction((state) => {
      const result = prepareApprovedStripeRefund(state, refundRequestId, actor, at);
      if (result.ok) result.refundRequestId = refundRequestId;
      return result;
    });
    if (!prepared.ok) return prepared;
    let providerRefund;
    try {
      providerRefund = prepared.partial
        ? await this.stripeGateway.createPartialRefund({ paymentIntentId: prepared.paymentIntentId, paymentId: prepared.paymentId, registrationId: prepared.registrationId, amountPence: prepared.refundAmountPence })
        : await this.stripeGateway.createFullRefund({ paymentIntentId: prepared.paymentIntentId, paymentId: prepared.paymentId });
    } catch {
      return this.repository.transaction((state) => failApprovedStripeRefund(state, prepared, at));
    }
    const result = await this.repository.transaction((state) => completeApprovedStripeRefund(state, prepared, providerRefund, at));
    if (result.ok && result.refundState === "refunded") {
      try {
        const snapshot = await this.repository.read(); const registration = snapshot.registrations.find((item) => item.id === result.registrationId); const runner = runnerFor(snapshot, registration);
        const key = `refund:${refundRequestId}:completed`; const before = snapshot.communications.length;
        if (runner) await this.communicate(snapshot, { registrationId: registration.id, template: "refund_completed", intendedRecipientAddress: runner.email, data: { runnerName: `${runner.firstName} ${runner.lastName}` } }, key, at);
        const receipt = snapshot.communications.length > before ? snapshot.communications.at(-1) : null;
        if (receipt) await this.repository.transaction((state) => { if (!state.communications.some((item) => item.idempotencyKey === key)) state.communications.push(receipt); return { ok: true }; });
      } catch { /* A notification failure must not roll back a completed refund. */ }
    }
    return result;
  }

  joinWaitingList(input, at = new Date(), invitationToken = null) {
    return this.repository.transaction(async (state) => {
      const accepting = (["local", "development"].includes(state.environment) && (state.registrationState === "test" || ["PRIVATE_LIVE", "OPEN"].includes(state.registrationState))) || (state.environment === "production" && ["PRIVATE_LIVE", "OPEN"].includes(state.registrationState));
      if (!accepting || !beforeRace(state, at)) return { ok: false, code: "REGISTRATION_NOT_ACCEPTING" };
      const requiresInvitation = state.environment === "production" && state.registrationState === "PRIVATE_LIVE"
        && (Boolean(invitationToken) || !publicWaitingListAvailable(state));
      if (requiresInvitation) {
        const access = authorizePrivateInvitation(state, invitationToken, { kind: "waiting_list_join", at });
        if (!access.ok) return { ok: false, code: "LINK_UNAVAILABLE" };
      }
      const firstName = String(input.firstName ?? "").trim(), lastName = String(input.lastName ?? "").trim(), email = normalizeEmail(input.email);
      if (!firstName || !lastName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, code: "VALIDATION_ERROR" };
      const existing = state.waitingList.find((item) => item.status === "waiting" && item.email === email);
      if (existing) return { ok: true, duplicate: true, waitingListEntry: { id: existing.id, status: existing.status } };
      if (requiresInvitation) {
        const consumed = authorizePrivateInvitation(state, invitationToken, { kind: "waiting_list_join", at, consume: true });
        if (!consumed.ok) return { ok: false, code: "LINK_UNAVAILABLE" };
      }
      const item = { id: `waiting_${crypto.randomUUID()}`, firstName, lastName, email, sequence: state.waitingList.length + 1, status: "waiting", joinedAt: iso(at) };
      state.waitingList.push(item);
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at), actorType: "runner", actorId: null, action: "waiting_list_join", subjectId: item.id, before: null, after: { sequence: item.sequence }, environment: state.environment });
      await this.communicate(state, { waitingListId: item.id, template: "waiting_list_joined", intendedRecipientAddress: email, data: { runnerName: `${firstName} ${lastName}` } }, `waiting-list:${item.id}:joined`, at);
      return { ok: true, waitingListEntry: { id: item.id, status: item.status } };
    });
  }

  acceptWaitingPlace(invitationToken, input, at = new Date()) {
    return this.repository.transaction((state) => {
      if (!beforeRace(state, at)) return { ok: false, code: "AFTER_RACE" };
      const result = acceptWaitingListOffer(state, invitationToken, input, at);
      if (!result.ok) return result;
      return { ok: true, registrationId: result.registration.id, managementToken: result.managementToken, pricing: result.pricing };
    });
  }

  async offerNextWaitingPlace(actor, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    const prepared = await this.repository.transaction((state) => {
      if (!beforeRace(state, at)) return { ok: false, code: "AFTER_RACE" };
      const result = createNextWaitingListOffer(state, actor, at);
      if (!result.ok) return result;
      return prepareWaitingListOfferDelivery(state, result, this.publicBaseUrl, at);
    });
    if (!prepared.ok) return prepared;
    const delivery = await this.orders.deliverPreparedOutboxAttempt(prepared.outboxAttemptId, at);
    return { ok: true, offer: prepared.offer, emailDeliveryFailed: delivery.ok === false, emailDelivery: delivery.sent === 1 ? "sent" : delivery.ok === false ? "failed" : "unchanged" };
  }

  async offerWaitingPlace(actor, waitingListId, { reason = null } = {}, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    const prepared = await this.repository.transaction((state) => {
      if (!beforeRace(state, at)) return { ok: false, code: "AFTER_RACE" };
      const result = createWaitingListOffer(state, waitingListId, actor, { reason }, at);
      if (!result.ok) return result;
      return prepareWaitingListOfferDelivery(state, result, this.publicBaseUrl, at);
    });
    if (!prepared.ok) return prepared;
    const delivery = await this.orders.deliverPreparedOutboxAttempt(prepared.outboxAttemptId, at);
    return { ok: true, offer: prepared.offer, emailDeliveryFailed: delivery.ok === false, emailDelivery: delivery.sent === 1 ? "sent" : delivery.ok === false ? "failed" : "unchanged" };
  }

  cancelWaitingPlaceOffer(actor, waitingListId, { reason = null } = {}, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction((state) => cancelWaitingListOffer(state, waitingListId, actor, { reason }, at));
  }

  async retryWaitingPlaceOfferEmail(actor, waitingListId, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    const prepared = await this.repository.transaction((state) => {
      if (!beforeRace(state, at)) return { ok: false, code: "AFTER_RACE" };
      const offer = state.waitingListOffers.find((item) => item.waitingListId === waitingListId && item.status === "offered");
      if (!offer) return { ok: false, code: "OFFER_NOT_ACTIVE" };
      const attempt = state.emailOutbox?.find((item) => item.waitingListOfferId === offer.id && item.purpose === "waiting_list_offer" && item.status !== "superseded");
      if (!attempt?.message && attempt?.status !== "sent") return { ok: false, code: "OFFER_EMAIL_RETRY_UNAVAILABLE" };
      if (!attempt) return { ok: false, code: "OFFER_EMAIL_RETRY_UNAVAILABLE" };
      state.auditEvents.push({ id: `audit_${crypto.randomUUID()}`, occurredAt: iso(at), actorType: actor.actorType, actorId: actor.id ?? null, action: "waiting_list_offer_email_retry_requested", subjectId: offer.id, before: null, after: { waitingListId }, environment: state.environment });
      return { ok: true, offer: { id: offer.id, expiresAt: offer.expiresAt }, outboxAttemptId: attempt.id };
    });
    if (!prepared.ok) return prepared;
    const delivery = await this.orders.deliverPreparedOutboxAttempt(prepared.outboxAttemptId, at);
    if (delivery.permanentFailure) return { ok: false, code: "OFFER_EMAIL_RETRY_UNAVAILABLE", offer: prepared.offer };
    if (delivery.retryNotDue) return { ok: false, code: "OFFER_EMAIL_RETRY_NOT_DUE", offer: prepared.offer };
    return { ok: true, offer: prepared.offer, duplicate: delivery.duplicate === true, inProgress: delivery.inProgress === true, emailDeliveryFailed: delivery.ok === false, emailDelivery: delivery.sent === 1 ? "sent" : delivery.ok === false ? "failed" : "unchanged" };
  }

  withdrawWaitingPlace(actor, waitingListId, { reason = null } = {}, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction((state) => {
      const result = withdrawWaitingListEntry(state, waitingListId, actor, { reason }, at);
      if (!result.ok) return result;
      return {
        ok: true,
        duplicate: result.duplicate,
        activeOfferCancelled: result.activeOfferCancelled,
        waitingListEntry: { id: result.waitingListEntry.id, status: result.waitingListEntry.status, withdrawnAt: result.waitingListEntry.withdrawnAt ?? null },
        capacity: capacitySummary(state)
      };
    });
  }

  declineWaitingPlace(token, at = new Date()) {
    return this.repository.transaction(async (state) => {
      const checked = inspectPrivateInvitation(state, token, { kind: "waiting_list_offer", at });
      if (!checked.ok) return { ok: false, code: "LINK_UNAVAILABLE" };
      const offer = state.waitingListOffers.find((item) => item.invitationId === checked.invitation.id);
      const waiting = state.waitingList.find((item) => item.id === offer?.waitingListId);
      const result = declineWaitingListOffer(state, offer?.id, { actorType: "runner" }, at);
      if (!result.ok) return result;
      return { ok: true, capacity: result.capacity };
    });
  }

  async retryDueWithdrawalNotifications(actor, { maxMessages = 4, includeTransfers = false } = {}, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 4) return { ok: false, code: "INVALID_RETRY_BATCH_SIZE" };
    const purposes = includeTransfers ? LIFECYCLE_NOTIFICATION_PURPOSES : WITHDRAWAL_NOTIFICATION_PURPOSES;
    const snapshot = await this.repository.read();
    if (!beforeRace(snapshot, at)) return { ok: true, sent: 0, status: "after_race" };
    const due = (snapshot.emailOutbox ?? [])
      .filter((item) => purposes.has(item.purpose)
        && ["prepared", "failed"].includes(item.status)
        && item.message
        && (!item.retryAfterAt || new Date(item.retryAfterAt) <= new Date(at)))
      .sort((left, right) => new Date(left.createdAt) - new Date(right.createdAt))
      .slice(0, maxMessages)
      .map((item) => item.id);
    let sent = 0;
    let failed = 0;
    for (const attemptId of due) {
      const result = await this.orders.deliverPreparedOutboxAttempt(attemptId, at).catch(() => ({ ok: false }));
      if (result.sent === 1) sent += 1;
      else if (result.ok === false) failed += 1;
    }
    const remaining = ((await this.repository.read()).emailOutbox ?? []).filter((item) => purposes.has(item.purpose)
      && ["prepared", "failed"].includes(item.status)
      && item.message).length;
    return { ok: true, attempted: due.length, sent, failed, remaining };
  }

  runScheduledWork(actor, at = new Date()) {
    if (!authorize(actor, "manage")) return Promise.resolve({ ok: false, code: "FORBIDDEN" });
    return this.repository.transaction(async (state) => {
      const scheduledEmail = { send: (message) => this.communicate(state, message, `scheduled:${message.template}:${hashToken(message.intendedRecipientAddress)}:${message.data?.expiresAt ?? iso(at)}`, at) };
      const result = await processScheduledRegistrationWork(state, { email: scheduledEmail, at, actor });
      state.schedulerStatus = {
        ...state.schedulerStatus,
        lastSuccessfulRunAt: iso(at),
        lastResult: {
          reminders: result.reminders,
          expiredOffers: result.expiredOffers,
          expiredPayments: result.expiredPayments,
          ...(result.paymentReviews ? { paymentReviews: result.paymentReviews } : {}),
          availablePlaceReleased: result.availablePlaceReleased
        }
      };
      return { ...result, allowEntryMail: beforeRace(state, at) };
    }).then(async (result) => {
      if (!result.ok) return result;
      const orderResult = await this.orders.runScheduledWork(at);
      const { allowEntryMail, ...summary } = result;
      const withdrawalNotificationRetries = allowEntryMail
        ? await this.retryDueWithdrawalNotifications(actor, { maxMessages: 4, includeTransfers: true }, at)
        : { ok: true, sent: 0, status: "after_race" };
      const emailHealth = reconcileEmailHealth(await this.repository.read(), at);
      return { ...summary, declarationReminders: orderResult.declarationReminders, abandonedOrders: orderResult.abandonedOrders, withdrawalNotificationRetries, emailHealth: { failed: emailHealth.initialConfirmations.failed, missing: emailHealth.initialConfirmations.missing, backlog: emailHealth.failedCommunicationBacklog, oldestFailedAgeMinutes: emailHealth.oldestFailedCommunicationAgeMinutes } };
    });
  }

  async runScheduledConfirmationRecovery(actor, { maxMessages = 4 } = {}, at = new Date()) {
    if (!authorize(actor, "manage")) return { ok: false, code: "FORBIDDEN" };
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > 4) return { ok: false, code: "INVALID_RECOVERY_BATCH_SIZE" };
    const hour = iso(at).slice(0, 13);
    const claimed = await this.repository.transaction((state) => {
      if (!beforeRace(state, at)) return { ok: true, run: false, status: "after_race", sent: 0 };
      state.scheduledWork ??= [];
      let campaign = state.scheduledWork.find((item) => item.type === "confirmation_email_recovery_campaign");
      if (!campaign) {
        campaign = { id: "confirmation_email_recovery_campaign", type: "confirmation_email_recovery_campaign", status: "active", createdAt: iso(at), lastStartedHour: null, completedAt: null, pausedAt: null, pauseCode: null, sent: 0 };
        state.scheduledWork.push(campaign);
      }
      if (campaign.status === "completed" || campaign.status === "paused") return { ok: true, run: false, status: campaign.status, sent: 0 };
      if (campaign.lastStartedHour === hour) return { ok: true, run: false, status: "already_run_this_hour", sent: 0 };
      campaign.lastStartedHour = hour;
      campaign.lastStartedAt = iso(at);
      return { ok: true, run: true, status: "active", sent: 0 };
    });
    if (!claimed.run) return claimed;

    let sent = 0;
    let remaining = null;
    let finalStatus = "active";
    let pauseCode = null;
    try {
      for (let index = 0; index < maxMessages; index += 1) {
        const preview = await this.orders.previewConfirmationRecovery(actor, at);
        if (!preview.ok) { finalStatus = "paused"; pauseCode = preview.code ?? "PREVIEW_FAILED"; break; }
        remaining = preview.recovery.required;
        if (remaining === 0) { finalStatus = "completed"; break; }
        const result = await this.orders.recoverOneConfirmation(actor, { previewFingerprint: preview.previewFingerprint, confirmation: "SEND 1 RECOVERY EMAIL" }, at);
        remaining = result.remaining ?? remaining;
        if (!result.ok) {
          if (result.code === "EMAIL_RATE_BUDGET_EXHAUSTED") break;
          finalStatus = "paused"; pauseCode = result.code ?? "RECOVERY_FAILED"; break;
        }
        if (result.sent !== 1) {
          finalStatus = "paused";
          pauseCode = result.inProgress ? "RECOVERY_IN_PROGRESS" : result.permanentFailure ? "PERMANENT_DELIVERY_FAILURE" : result.retryNotDue ? "RETRY_NOT_DUE" : "AMBIGUOUS_RECOVERY_RESULT";
          break;
        }
        sent += 1;
        if (remaining === 0) { finalStatus = "completed"; break; }
      }
    } catch {
      finalStatus = "paused";
      pauseCode = "UNEXPECTED_RECOVERY_FAILURE";
    }

    await this.repository.transaction((state) => {
      const campaign = (state.scheduledWork ?? []).find((item) => item.type === "confirmation_email_recovery_campaign");
      if (!campaign) return { ok: false, code: "RECOVERY_CAMPAIGN_MISSING" };
      campaign.sent = (campaign.sent ?? 0) + sent;
      campaign.lastFinishedAt = iso(at);
      campaign.lastBatchSent = sent;
      campaign.lastKnownRemaining = remaining;
      if (finalStatus === "completed") { campaign.status = "completed"; campaign.completedAt = iso(at); }
      if (finalStatus === "paused") { campaign.status = "paused"; campaign.pausedAt = iso(at); campaign.pauseCode = pauseCode; }
      state.schedulerStatus = { ...state.schedulerStatus, confirmationRecovery: { status: campaign.status, lastFinishedAt: campaign.lastFinishedAt, lastBatchSent: sent, lastKnownRemaining: remaining, pauseCode: campaign.pauseCode } };
      return { ok: true };
    });
    return { ok: finalStatus !== "paused", status: finalStatus, sent, remaining, code: pauseCode };
  }
}
