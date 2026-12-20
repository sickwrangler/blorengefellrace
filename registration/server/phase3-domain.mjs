import crypto from "node:crypto";
import { WFRA_SENIOR_ENTRY_DECLARATION } from "../declarations.mjs";

export const PHASE3_REGISTRATION_STATES = Object.freeze(["CLOSED", "PRIVATE_LIVE", "OPEN", "PAUSED", "CLOSED_FINAL"]);
export const PRIVATE_INVITATION_KINDS = Object.freeze(["registration", "waiting_list_join", "waiting_list_offer", "stripe_provider_proof"]);
export const PROVIDER_PROOF_INVITATION_HOURS = 2;
export const MANAGEMENT_TOKEN_LIFETIME_HOURS = 24;
export const TIMING_GENDERS = Object.freeze(["female", "male", "open"]);
export const RACE_CATEGORIES = Object.freeze(["Female", "Male / Open"]);
export const REFUND_STATES = Object.freeze(["requested", "approved", "rejected", "refunded"]);

export const PHASE3_EVENT = Object.freeze({
  id: "blorenge-2026",
  name: "Blorenge Fell Race 2026",
  raceDate: "2026-11-28",
  timezone: "Europe/London",
  raceStartLocal: "2026-11-28T13:00:00",
  raceStartUtc: "2026-11-28T13:00:00.000Z",
  capacity: 120,
  entryFeePence: 600,
  wfraMemberPricePence: 400,
  transferCutoffLocal: "2026-11-27T23:59:00",
  transferCutoffUtc: "2026-11-27T23:59:00.000Z",
  refundCutoffLocal: "2026-10-28T23:59:00",
  refundCutoffUtc: "2026-10-28T23:59:00.000Z",
  // Retained as a compatibility alias for stored state and older clients.
  transferRefundCutoffLocal: "2026-10-28T23:59:00",
  transferRefundCutoffUtc: "2026-10-28T23:59:00.000Z",
  waitingListOfferHours: 48,
  waitingListReminderHours: 24,
  raceNumbersInitiallyAssigned: false,
  declaration: Object.freeze({
    identifier: WFRA_SENIOR_ENTRY_DECLARATION.identifier,
    version: WFRA_SENIOR_ENTRY_DECLARATION.version,
    contentStatus: "organiser-supplied-versioned-content"
  })
});

const transitions = Object.freeze({
  CLOSED: ["PRIVATE_LIVE", "OPEN", "CLOSED_FINAL"],
  PRIVATE_LIVE: ["CLOSED", "OPEN", "PAUSED", "CLOSED_FINAL"],
  OPEN: ["PAUSED", "CLOSED_FINAL"],
  PAUSED: ["CLOSED", "PRIVATE_LIVE", "OPEN", "CLOSED_FINAL"],
  CLOSED_FINAL: []
});
const shortId = (prefix) => `${prefix}_${crypto.randomUUID()}`;

export function registrationReference(registration, environment) {
  if (registration?.testReference) return registration.testReference;
  // Direct registrations originally had only the internal UUID.
  const directId = /^reg_([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(registration?.id ?? "")?.[1];
  if (!directId) return "";
  const prefix = environment === "production" ? "BFR" : "TEST";
  return `${prefix}-${directId.replaceAll("-", "").toUpperCase()}`;
}

export function registrationEmergencyContact(state, registration, runner) {
  const stored = (state.emergencyContacts ?? []).find((contact) => contact.registrationId === registration.id)
    ?? (state.emergencyContacts ?? []).find((contact) => !contact.registrationId && contact.runnerId === registration.runnerId);
  if (runner?.anonymisedAt) return undefined;
  if (stored || !runner) return stored;
  // Earlier direct registrations kept the submitted contact on the runner.
  if (runner.emergencyContactName || runner.emergencyContactPhone) {
    return { name: runner.emergencyContactName, phone: runner.emergencyContactPhone };
  }
}

export function acceptedWaitingListRegistration(state, registrationId) {
  return (state.auditEvents ?? []).some((event) => event.action === "waiting_list_offer_accepted" && event.after?.registrationId === registrationId);
}

export function hasWaivedEntryFee(registration) {
  return registration?.entryFeeWaiver != null;
}
const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
const opaqueToken = () => crypto.randomBytes(32).toString("base64url");
const iso = (value = new Date()) => new Date(value).toISOString();
const organiser = (actor) => Boolean(actor?.authenticated && ["organiser", "Organiser", "administrator"].includes(actor.role));
const activeRegistration = (entry) => !entry.deletedAt && !["cancelled", "place_released", "withdrawn"].includes(entry.entryStatus);

export function managementTokenExpiry(at = new Date()) {
  const issuedAt = new Date(at);
  return Number.isFinite(issuedAt.valueOf()) ? new Date(issuedAt.getTime() + MANAGEMENT_TOKEN_LIFETIME_HOURS * 3_600_000).toISOString() : null;
}

export function managementTokenIsExpired(token, at = new Date()) {
  const expiresAt = token?.expiresAt ?? (token?.issuedAt ? managementTokenExpiry(token.issuedAt) : null);
  const expiry = new Date(expiresAt);
  const checkedAt = new Date(at);
  return !expiresAt || !Number.isFinite(expiry.valueOf()) || !Number.isFinite(checkedAt.valueOf()) || expiry <= checkedAt;
}

function recordAudit(state, actor, action, subjectId = null, before = null, after = null, at = new Date()) {
  state.auditEvents.push({
    id: shortId("audit"), occurredAt: iso(at), actorType: actor?.actorType ?? "runner",
    actorId: actor?.id ?? null, action, subjectId, before, after, environment: state.environment
  });
}

export function createPhase3State({ environment = "development", registrationState, declarationVersion = WFRA_SENIOR_ENTRY_DECLARATION.version, wfraMemberPricePence = PHASE3_EVENT.wfraMemberPricePence, under18EntriesEnabled = environment !== "production" } = {}) {
  const requested = PHASE3_REGISTRATION_STATES.includes(registrationState) ? registrationState : "CLOSED";
  return {
    schemaVersion: 3,
    environment,
    registrationState: environment === "production" ? "CLOSED" : requested,
    event: {
      ...PHASE3_EVENT,
      wfraMemberPricePence: Number.isInteger(wfraMemberPricePence) && wfraMemberPricePence >= 0 ? wfraMemberPricePence : PHASE3_EVENT.wfraMemberPricePence,
      under18EntriesEnabled: under18EntriesEnabled === true,
      declaration: { ...PHASE3_EVENT.declaration, version: declarationVersion }
    },
    runners: [], registrations: [], emergencyContacts: [], payments: [], declarations: [], managementTokens: [],
    privateInvitations: [], waitingList: [], waitingListOffers: [], refundRequests: [], auditEvents: []
  };
}

export function transitionRegistrationState(state, nextState, actor, { expectedState = state.registrationState, at = new Date() } = {}) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  if (!PHASE3_REGISTRATION_STATES.includes(nextState)) return { ok: false, code: "INVALID_STATE" };
  if (expectedState !== state.registrationState) return { ok: false, code: "STATE_CONFLICT" };
  if (nextState === state.registrationState) return { ok: true, state: nextState, unchanged: true };
  if (!transitions[state.registrationState]?.includes(nextState)) return { ok: false, code: "FORBIDDEN_TRANSITION" };
  const before = state.registrationState;
  state.registrationState = nextState;
  if (state.environment === "production") state.phase3RegistrationState = nextState;
  recordAudit(state, actor, "registration_state_changed", state.event.id, { state: before }, { state: nextState }, at);
  return { ok: true, state: nextState };
}

export function environmentStateLabel(environment, state, { runner = false } = {}) {
  const stateLabel = state === "PRIVATE_LIVE" ? "Private" : state === "CLOSED_FINAL" ? "Closed" : `${state[0]}${state.slice(1).toLowerCase()}`;
  if (runner && environment === "production" && state === "OPEN") return "";
  const environmentLabel = environment === "production" ? "Production" : "Development";
  return `${environmentLabel} · ${stateLabel}`;
}

export function issuePrivateInvitation(state, input, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  if (!PRIVATE_INVITATION_KINDS.includes(input.kind)) return { ok: false, code: "INVALID_INVITATION_KIND" };
  const expiresAt = new Date(input.expiresAt);
  if (!Number.isFinite(expiresAt.valueOf()) || expiresAt <= new Date(at)) return { ok: false, code: "INVALID_EXPIRY" };
  const token = opaqueToken();
  const invitation = {
    id: shortId("invite"), kind: input.kind, tokenHash: hashToken(token), createdAt: iso(at),
    expiresAt: expiresAt.toISOString(), revokedAt: null, lastUsedAt: null,
    uses: 0, maximumUses: Number.isInteger(input.maximumUses) && input.maximumUses > 0 ? input.maximumUses : 1,
    waitingListId: input.waitingListId ?? null, registrationId: input.registrationId ?? null
  };
  state.privateInvitations.push(invitation);
  recordAudit(state, actor, "private_invitation_created", invitation.id, null, { kind: invitation.kind, expiresAt: invitation.expiresAt }, at);
  return { ok: true, invitation: { ...invitation, tokenHash: undefined }, token };
}

export function inspectPrivateInvitation(state, token, { kind, at = new Date(), consume = false } = {}) {
  const invitation = state.privateInvitations.find((item) => item.tokenHash === hashToken(token));
  if (!invitation) return { ok: false, code: "INVITATION_NOT_FOUND" };
  if (invitation.revokedAt) return { ok: false, code: "INVITATION_REVOKED" };
  if (new Date(invitation.expiresAt) <= new Date(at)) return { ok: false, code: "INVITATION_EXPIRED" };
  if (kind && invitation.kind !== kind) return { ok: false, code: "INVITATION_WRONG_PURPOSE" };
  if (invitation.uses >= invitation.maximumUses) return { ok: false, code: "INVITATION_USED" };
  if (consume) { invitation.uses += 1; invitation.lastUsedAt = iso(at); }
  return { ok: true, invitation: { ...invitation, tokenHash: undefined } };
}

export function authorizePrivateInvitation(state, token, { kind, at = new Date(), consume = false, allowDevelopmentTest = false } = {}) {
  const closedProviderProof = kind === "stripe_provider_proof" && state.environment === "production" && state.registrationState === "CLOSED" && (state.phase3RegistrationState ?? "CLOSED") === "CLOSED";
  const statePermitsPrivateAccess = closedProviderProof || ["PRIVATE_LIVE", "OPEN"].includes(state.registrationState) || (allowDevelopmentTest && state.environment !== "production" && state.registrationState === "test");
  if (!statePermitsPrivateAccess) return { ok: false, code: "REGISTRATION_NOT_ACCEPTING" };
  const checked = inspectPrivateInvitation(state, token, { kind, at, consume: false });
  if (!checked.ok) return checked;
  if (kind === "waiting_list_offer") {
    const offer = state.waitingListOffers?.find((item) => item.invitationId === checked.invitation.id);
    if (!offer || offer.status !== "offered" || new Date(offer.expiresAt) <= new Date(at)) return { ok: false, code: "OFFER_NOT_ACTIVE" };
  }
  return consume ? inspectPrivateInvitation(state, token, { kind, at, consume: true }) : checked;
}

export function revokePrivateInvitation(state, invitationId, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const invitation = state.privateInvitations.find((item) => item.id === invitationId);
  if (!invitation) return { ok: false, code: "NOT_FOUND" };
  if (!invitation.revokedAt) {
    invitation.revokedAt = iso(at);
    const offer = state.waitingListOffers?.find((item) => item.invitationId === invitation.id && item.status === "offered");
    if (offer) {
      offer.status = "revoked"; offer.completedAt = iso(at);
      const waiting = state.waitingList?.find((item) => item.id === offer.waitingListId); if (waiting) waiting.status = "waiting";
    }
    recordAudit(state, actor, "private_invitation_revoked", invitation.id, null, { kind: invitation.kind }, at);
  }
  return { ok: true };
}

export function expirePrivateInvitation(state, invitationId, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const invitation = state.privateInvitations.find((item) => item.id === invitationId);
  if (!invitation) return { ok: false, code: "NOT_FOUND" };
  invitation.expiresAt = iso(at);
  const offer = state.waitingListOffers?.find((item) => item.invitationId === invitation.id && item.status === "offered");
  if (offer) {
    offer.status = "expired"; offer.completedAt = iso(at);
    const waiting = state.waitingList?.find((item) => item.id === offer.waitingListId); if (waiting) waiting.status = "waiting";
  }
  recordAudit(state, actor, "private_invitation_expired", invitation.id, null, { kind: invitation.kind }, at);
  return { ok: true };
}

export function canUsePublicRegistration(state, { invitationToken = null, kind = "registration", at = new Date() } = {}) {
  if (state.registrationState === "OPEN" && !invitationToken) return { ok: true, access: "public" };
  if (!["PRIVATE_LIVE", "OPEN"].includes(state.registrationState)) return { ok: false, code: "REGISTRATION_NOT_ACCEPTING" };
  const invitation = authorizePrivateInvitation(state, invitationToken, { kind, at });
  return invitation.ok ? { ok: true, access: "private", invitation: invitation.invitation } : invitation;
}

export function validateProductionRunner(input, { raceDate = PHASE3_EVENT.raceDate, under18EntriesEnabled = true } = {}) {
  const errors = {};
  const required = ["email", "firstName", "lastName", "phone", "addressLine1", "city", "postcode", "raceCategory", "dateOfBirth", "emergencyContactName", "emergencyContactPhone"];
  for (const field of required) if (!String(input[field] ?? "").trim()) errors[field] = "This field is required.";
  if (input.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(input.email).trim())) errors.email = "Enter a valid email address.";
  if (input.raceCategory && !RACE_CATEGORIES.includes(input.raceCategory)) errors.raceCategory = "Select Female or Male / Open.";
  if (input.gender !== undefined && !TIMING_GENDERS.includes(input.gender)) errors.gender = "Select Female, Male or Open.";
  const age = ageOnRaceDate(input.dateOfBirth, raceDate);
  if (!Number.isFinite(age)) errors.dateOfBirth = "Enter a valid date of birth.";
  else if (age < 16) errors.dateOfBirth = "Entrants must be at least 16 on race day.";
  else if (age < 18 && under18EntriesEnabled !== true) errors.dateOfBirth = "Entries for runners aged 16 or 17 are not currently enabled.";
  if (input.wfraMember && !String(input.wfraMembershipNumber ?? "").trim()) errors.wfraMembershipNumber = "Enter the WFRA membership number.";
  if (String(input.wfraMembershipNumber ?? "").length > 80 || /[\u0000-\u001f\u007f]/.test(String(input.wfraMembershipNumber ?? ""))) errors.wfraMembershipNumber = "Use no more than 80 ordinary text characters.";
  return errors;
}

export function ageOnRaceDate(dateOfBirth, raceDate = PHASE3_EVENT.raceDate) {
  const birth = new Date(`${dateOfBirth}T00:00:00Z`); const race = new Date(`${raceDate}T00:00:00Z`);
  if (!Number.isFinite(birth.valueOf()) || !Number.isFinite(race.valueOf()) || birth > race) return NaN;
  let age = race.getUTCFullYear() - birth.getUTCFullYear();
  if (race.getUTCMonth() < birth.getUTCMonth() || (race.getUTCMonth() === birth.getUTCMonth() && race.getUTCDate() < birth.getUTCDate())) age -= 1;
  return age;
}

export function calculateEntryPrice(event, runnerInput = {}) {
  const standardPricePence = event.entryFeePence;
  const configuredMemberPrice = Number.isInteger(event.wfraMemberPricePence) && event.wfraMemberPricePence >= 0 ? event.wfraMemberPricePence : null;
  const eligible = runnerInput.wfraMember === true && Boolean(String(runnerInput.wfraMembershipNumber ?? "").trim());
  const wfraDiscountApplied = eligible && configuredMemberPrice !== null;
  return {
    standardPricePence,
    wfraMemberPricePence: configuredMemberPrice,
    priceActuallyChargedPence: wfraDiscountApplied ? configuredMemberPrice : standardPricePence,
    adjustmentReason: wfraDiscountApplied ? "WFRA_MEMBER_SELF_DECLARED" : eligible ? "WFRA_MEMBER_PRICE_NOT_CONFIGURED" : "STANDARD_ENTRY",
    wfraDiscountApplied,
    membershipVerification: "not_automatically_verified"
  };
}

export function capacitySummary(state) {
  const confirmed = state.registrations.filter((item) => activeRegistration(item) && item.placeStatus === "confirmed").length;
  const paymentReserved = state.registrations.filter((item) => activeRegistration(item) && item.placeStatus === "payment_reserved").length;
  const offerReserved = state.waitingListOffers.filter((item) => item.status === "offered").length;
  const reserved = confirmed + paymentReserved + offerReserved;
  return { capacity: state.event.capacity, confirmed, paymentReserved, offerReserved, reserved, remaining: Math.max(0, state.event.capacity - reserved), waiting: state.waitingList.filter((item) => item.status === "waiting").length };
}

// Scheduled entry mail has no purpose after the event starts. Keep expiry and settlement running.
export function beforeRace(state, at) {
  const start = state.event?.raceStartUtc ?? PHASE3_EVENT.raceStartUtc;
  return new Date(at).getTime() < Date.parse(start);
}

export function publicWaitingListAvailable(state, capacity = capacitySummary(state)) {
  if (state.registrationState === "OPEN") return true;
  if (state.environment !== "production" || state.registrationState !== "PRIVATE_LIVE") return false;
  return capacity.remaining === 0 || capacity.waiting > 0
    || state.auditEvents.some((event) => event.action === "registration_state_changed" && event.after?.state === "OPEN");
}

export function addPlaceRegistration(state, { runnerId, placeStatus = "payment_reserved" }, actor = { actorType: "runner" }, at = new Date()) {
  if (!["payment_reserved", "confirmed"].includes(placeStatus)) return { ok: false, code: "INVALID_PLACE_STATUS" };
  if (capacitySummary(state).remaining < 1) return { ok: false, code: "CAPACITY_FULL" };
  const registration = { id: shortId("reg"), runnerId, entryStatus: "active", placeStatus, raceNumber: null, createdAt: iso(at), updatedAt: iso(at), deletedAt: null };
  state.registrations.push(registration);
  recordAudit(state, actor, "registration_created", registration.id, null, { placeStatus }, at);
  return { ok: true, registration };
}

export function addOrganiserEntry(state, input, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  if (input === null || typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "INVALID_ENTRY_INPUT" };
  if (input.confirmFeeWaiver !== true) return { ok: false, code: "FEE_WAIVER_CONFIRMATION_REQUIRED" };
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason || reason.length > 250) return { ok: false, code: "ORGANISER_ENTRY_REASON_REQUIRED" };

  const sourceReference = input.restoreReference;
  if (sourceReference !== undefined && (typeof sourceReference !== "string" || !sourceReference.trim())) {
    return { ok: false, code: "RESTORE_ENTRY_MISMATCH" };
  }
  const source = sourceReference && state.registrations.find((entry) =>
    !entry.deletedAt && registrationReference(entry, state.environment) === sourceReference);
  const sourceRunner = source && state.runners.find((runner) => runner.id === source.runnerId);
  if (sourceReference && (!sourceRunner || sourceRunner.anonymisedAt ||
    String(input.expectedEmail ?? "").trim().toLowerCase() !== sourceRunner.email?.trim().toLowerCase())) {
    return { ok: false, code: "RESTORE_ENTRY_MISMATCH" };
  }
  if (source) {
    const payment = state.payments.find((item) => item.registrationId === source.id || item.registrationIds?.includes(source.id));
    if (source.entryStatus !== "place_released" || source.placeStatus !== "none" ||
      !(payment?.status === "refunded" || payment?.refundedRegistrationIds?.includes(source.id))) {
      return { ok: false, code: "RESTORE_REFUNDED_ENTRY_REQUIRED" };
    }
    const replacement = state.registrations.find((entry) => entry.entryFeeWaiver?.restoredFromRegistrationId === source.id);
    if (replacement && !activeRegistration(replacement)) return { ok: false, code: "RESTORED_ENTRY_NO_LONGER_ACTIVE" };
    if (replacement) return { ok: true, duplicate: true, registration: replacement };
  }

  const sourceContact = source && registrationEmergencyContact(state, source, sourceRunner);
  const details = source ? {
    ...sourceRunner,
    emergencyContactName: sourceContact?.name,
    emergencyContactPhone: sourceContact?.phone
  } : input.runner ?? {};
  const runner = { id: shortId("runner") };
  for (const field of ["email", "firstName", "lastName", "phone", "addressLine1", "addressLine2", "city", "postcode", "dateOfBirth", "raceCategory", "club", "wfraMembershipNumber"]) {
    runner[field] = typeof details[field] === "string" ? details[field].trim() : "";
  }
  if (details.gender !== undefined && details.gender !== null) runner.gender = details.gender;
  runner.email = runner.email.toLowerCase();
  runner.raceCategory ||= typeof details.genderCategory === "string" ? details.genderCategory.trim() : "";
  runner.wfraMember = details.wfraMember === true;
  const emergencyContactName = typeof details.emergencyContactName === "string" ? details.emergencyContactName.trim() : "";
  const emergencyContactPhone = typeof details.emergencyContactPhone === "string" ? details.emergencyContactPhone.trim() : "";
  const errors = validateProductionRunner({ ...runner, emergencyContactName, emergencyContactPhone }, {
    raceDate: state.event.raceDate,
    under18EntriesEnabled: state.event.under18EntriesEnabled !== false
  });
  if (Object.keys(errors).length) return { ok: false, code: "VALIDATION_ERROR", errors };
  if (!runner.wfraMember) runner.wfraMembershipNumber = null;

  const matchingRunnerIds = new Set(state.runners
    .filter((item) => item.email?.trim().toLowerCase() === runner.email)
    .map((item) => item.id));
  const currentEntry = state.registrations.find((entry) => activeRegistration(entry) &&
    ["confirmed", "payment_reserved"].includes(entry.placeStatus) && matchingRunnerIds.has(entry.runnerId));
  if (currentEntry) return { ok: false, code: "DUPLICATE_ACTIVE_ENTRY" };
  const matchingEntries = state.registrations.filter((entry) => matchingRunnerIds.has(entry.runnerId) && activeRegistration(entry));
  if (matchingEntries.some((entry) => state.payments.some((payment) =>
    (payment.registrationId === entry.id || payment.registrationIds?.includes(entry.id)) &&
    !payment.refundedRegistrationIds?.includes(entry.id) &&
    (["paid", "processing", "checkout_pending"].includes(payment.status) ||
      (payment.status === "expired" && payment.webhookReconciliationState === "locally_expired_awaiting_webhook") ||
      payment.reservationReview?.status === "open")))) {
    return { ok: false, code: "EXISTING_PAYMENT_REQUIRES_REVIEW" };
  }
  const waiting = state.waitingList.filter((item) => item.email?.trim().toLowerCase() === runner.email);
  if (waiting.some((item) => item.status === "offered")) return { ok: false, code: "ACTIVE_WAITING_LIST_OFFER" };
  if (capacitySummary(state).remaining < 1) return { ok: false, code: "CAPACITY_FULL" };

  const { registration } = addPlaceRegistration(state, { runnerId: runner.id, placeStatus: "confirmed" }, actor, at);
  Object.assign(registration, {
    eventId: state.event.id,
    environment: state.environment,
    priceActuallyChargedPence: 0,
    entryFeeWaiver: { reason, restoredFromRegistrationId: source?.id ?? null },
    declarationStatus: "pending",
    declarationCompletionMethod: null
  });
  state.runners.push(runner);
  state.emergencyContacts.push({
    id: shortId("emergency"), registrationId: registration.id, name: emergencyContactName, phone: emergencyContactPhone, deleteAfterEvent: true
  });
  const declaration = source && [...state.declarations].reverse().find((item) =>
    item.registrationId === source.id && item.runnerId === sourceRunner.id && item.accepted === true &&
    !item.revokedAt && item.declarationIdentifier === state.event.declarationIdentifier &&
    item.declarationVersion === state.event.declarationVersion);
  if (declaration) {
    state.declarations.push({
      ...declaration, id: shortId("declaration"), registrationId: registration.id, runnerId: runner.id,
      restoredFromDeclarationId: declaration.id
    });
    registration.declarationStatus = "complete";
    registration.declarationCompletionMethod = declaration.completionMethod;
  }
  for (const item of waiting.filter((entry) => entry.status === "waiting")) {
    withdrawWaitingListEntry(state, item.id, actor, { reason: "Confirmed through an organiser entry" }, at);
  }
  recordAudit(state, actor, "entry_fee_waived", registration.id, null, {
    ...registration.entryFeeWaiver, restoredFromDeclarationId: declaration?.id ?? null
  }, at);
  return { ok: true, duplicate: false, registration };
}

function validateDeclarationInput(state, declaration) {
  const configured = state.event?.declaration;
  if (!configured?.version || declaration?.declarationIdentifier !== configured.identifier || declaration?.declarationVersion !== configured.version) return { ok: false, code: "DECLARATION_VERSION_UNAVAILABLE" };
  if (declaration.accepted !== true || !String(declaration.typedFullName ?? "").trim()) return { ok: false, code: "DECLARATION_NOT_ACCEPTED" };
  if (!["Competitor", "Parent / Legal Guardian"].includes(declaration.signatoryRole)) return { ok: false, code: "DECLARATION_SIGNATORY_REQUIRED" };
  return { ok: true };
}

function validateUnder18Declaration(state, runner, declaration) {
  const age = ageOnRaceDate(runner.dateOfBirth, state.event.raceDate);
  if (age < state.event.minimumAge) return { ok: false, code: "MINIMUM_AGE" };
  if (age < 18 && declaration.signatoryRole !== "Parent / Legal Guardian") return { ok: false, code: "GUARDIAN_DECLARATION_REQUIRED" };
  if (age >= 18 && declaration.signatoryRole !== "Competitor") return { ok: false, code: "INVALID_SIGNATORY_ROLE" };
  return { ok: true };
}

function storeRunner(state, input) {
  const runner = { id: shortId("runner") };
  for (const field of ["email", "firstName", "lastName", "phone", "addressLine1", "addressLine2", "city", "postcode", "raceCategory", "gender", "dateOfBirth", "club", "wfraMember", "wfraMembershipNumber", "emergencyContactName", "emergencyContactPhone"]) runner[field] = typeof input[field] === "string" ? input[field].trim() : input[field];
  if (runner.wfraMember !== true) runner.wfraMembershipNumber = null;
  runner.wfraMembershipVerified = false;
  state.runners.push(runner);
  return runner;
}

export function beginProductionRegistration(state, input, { invitationToken = null, at = new Date() } = {}) {
  const access = canUsePublicRegistration(state, { invitationToken, kind: "registration", at });
  if (!access.ok) return access;
  const errors = validateProductionRunner(input.runner ?? {}, { raceDate: state.event.raceDate, under18EntriesEnabled: state.event.under18EntriesEnabled !== false });
  if (Object.keys(errors).length) return { ok: false, code: "VALIDATION_ERROR", errors };
  const declarationCheck = validateDeclarationInput(state, input.declaration);
  if (!declarationCheck.ok) return declarationCheck;
  const under18Check = validateUnder18Declaration(state, input.runner, input.declaration);
  if (!under18Check.ok) return under18Check;
  if (capacitySummary(state).remaining < 1) return { ok: false, code: "CAPACITY_FULL" };
  if (state.runners.some((item) => item.email.toLowerCase() === input.runner.email.trim().toLowerCase()) && state.registrations.some((item) => item.runnerId === state.runners.find((runner) => runner.email.toLowerCase() === input.runner.email.trim().toLowerCase())?.id && activeRegistration(item))) return { ok: false, code: "DUPLICATE" };
  if (access.access === "private") {
    const consumed = authorizePrivateInvitation(state, invitationToken, { kind: "registration", at, consume: true });
    if (!consumed.ok) return consumed;
  }
  const runner = storeRunner(state, input.runner);
  const registration = addPlaceRegistration(state, { runnerId: runner.id, placeStatus: "payment_reserved" }, { actorType: "runner" }, at).registration;
  const pricing = calculateEntryPrice(state.event, input.runner);
  runner.wfraDiscountApplied = pricing.wfraDiscountApplied;
  state.payments.push({ id: shortId("payment"), registrationId: registration.id, status: "not_configured", provider: null, externalCall: false, ...pricing, createdAt: iso(at) });
  recordAudit(state, { actorType: "system" }, "entry_price_calculated", registration.id, null, { priceActuallyChargedPence: pricing.priceActuallyChargedPence, adjustmentReason: pricing.adjustmentReason, wfraDiscountApplied: pricing.wfraDiscountApplied }, at);
  recordDeclaration(state, { ...input.declaration, registrationId: registration.id }, at);
  const managementToken = issueManagementToken(state, registration.id, { actorType: "system" }, at).token;
  return { ok: true, registration, managementToken, pricing };
}

export function joinWaitingList(state, input, { invitationToken = null, at = new Date() } = {}) {
  const access = canUsePublicRegistration(state, { invitationToken, kind: "waiting_list_join", at });
  if (!access.ok) return access;
  const minimal = { firstName: String(input.firstName ?? "").trim(), lastName: String(input.lastName ?? "").trim(), email: String(input.email ?? "").trim().toLowerCase() };
  if (!minimal.firstName || !minimal.lastName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(minimal.email)) return { ok: false, code: "VALIDATION_ERROR" };
  if (state.waitingList.some((item) => item.status === "waiting" && item.email === minimal.email)) return { ok: false, code: "DUPLICATE" };
  if (access.access === "private") {
    const consumed = authorizePrivateInvitation(state, invitationToken, { kind: "waiting_list_join", at, consume: true });
    if (!consumed.ok) return consumed;
  }
  const item = { id: shortId("waiting"), ...minimal, sequence: state.waitingList.length + 1, status: "waiting", joinedAt: iso(at) };
  state.waitingList.push(item);
  recordAudit(state, { actorType: "runner" }, "waiting_list_join", item.id, null, { sequence: item.sequence }, at);
  return { ok: true, waitingListEntry: item };
}

function waitingListReason(value) {
  const reason = String(value ?? "").trim();
  return reason.length <= 250 ? { ok: true, reason: reason || null } : { ok: false, code: "WAITING_LIST_REASON_TOO_LONG" };
}

export function eligibleWaitingListEntries(state) {
  return (state.waitingList ?? []).filter((item) => item.status === "waiting").sort((a, b) => a.sequence - b.sequence);
}

export function waitingListPriorityActive(state) {
  return eligibleWaitingListEntries(state).length > 0;
}

export function createWaitingListOffer(state, waitingListId, actor, { reason = null } = {}, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  if (capacitySummary(state).remaining < 1) return { ok: false, code: "CAPACITY_FULL" };
  const reasonResult = waitingListReason(reason);
  if (!reasonResult.ok) return reasonResult;
  const eligible = eligibleWaitingListEntries(state);
  const waiting = waitingListId ? eligible.find((item) => item.id === waitingListId) : eligible[0];
  if (!waiting) return { ok: false, code: waitingListId ? "WAITING_LIST_ENTRY_NOT_ELIGIBLE" : "WAITING_LIST_EMPTY" };
  const bypassedFifo = Boolean(waitingListId && eligible[0]?.id !== waiting.id);
  if (bypassedFifo && !reasonResult.reason) return { ok: false, code: "WAITING_LIST_BYPASS_REASON_REQUIRED" };
  const expiresAt = new Date(new Date(at).getTime() + state.event.waitingListOfferHours * 3_600_000);
  const reminderAt = new Date(new Date(at).getTime() + state.event.waitingListReminderHours * 3_600_000);
  const issued = issuePrivateInvitation(state, { kind: "waiting_list_offer", waitingListId: waiting.id, expiresAt }, actor, at);
  const offer = { id: shortId("offer"), waitingListId: waiting.id, invitationId: issued.invitation.id, status: "offered", createdAt: iso(at), reminderAt: reminderAt.toISOString(), expiresAt: expiresAt.toISOString() };
  waiting.status = "offered";
  state.waitingListOffers.push(offer);
  recordAudit(state, actor, "waiting_list_offer_created", offer.id, null, { waitingListId: waiting.id, expiresAt: offer.expiresAt, selection: waitingListId ? "specific" : "next", bypassedFifo, reason: reasonResult.reason }, at);
  return { ok: true, offer, token: issued.token };
}

export function createNextWaitingListOffer(state, actor, at = new Date()) {
  return createWaitingListOffer(state, null, actor, {}, at);
}

function finishOffer(state, offer, status, actor, at, auditDetails = {}) {
  offer.status = status;
  offer.completedAt = iso(at);
  const waiting = state.waitingList.find((item) => item.id === offer.waitingListId);
  if (waiting) waiting.status = status;
  const invitation = state.privateInvitations.find((item) => item.id === offer.invitationId);
  if (invitation && !invitation.revokedAt) invitation.revokedAt = iso(at);
  recordAudit(state, actor, `waiting_list_offer_${status}`, offer.id, null, { waitingListId: offer.waitingListId, ...auditDetails }, at);
}

function supersedeWaitingOfferEmail(state, offer, at) {
  for (const attempt of (state.emailOutbox ?? []).filter((item) => item.waitingListOfferId === offer.id && item.status !== "sent" && item.status !== "superseded")) {
    attempt.status = "superseded";
    attempt.message = null;
    attempt.updatedAt = iso(at);
  }
}

export function cancelWaitingListOffer(state, waitingListId, actor, { reason = null } = {}, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const reasonResult = waitingListReason(reason);
  if (!reasonResult.ok) return reasonResult;
  const waiting = state.waitingList.find((item) => item.id === waitingListId);
  const offer = state.waitingListOffers.find((item) => item.waitingListId === waitingListId && item.status === "offered");
  if (!waiting || !offer || waiting.status !== "offered") return { ok: false, code: "OFFER_NOT_ACTIVE" };
  finishOffer(state, offer, "cancelled", actor, at, { reason: reasonResult.reason, returnedToWaiting: true });
  supersedeWaitingOfferEmail(state, offer, at);
  waiting.status = "waiting";
  return { ok: true, offer, waitingListEntry: waiting, capacity: capacitySummary(state) };
}

export function withdrawWaitingListEntry(state, waitingListId, actor, { reason = null } = {}, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const reasonResult = waitingListReason(reason);
  if (!reasonResult.ok) return reasonResult;
  const waiting = state.waitingList.find((item) => item.id === waitingListId);
  if (!waiting) return { ok: false, code: "WAITING_LIST_ENTRY_NOT_FOUND" };
  if (waiting.status === "withdrawn") return { ok: true, duplicate: true, waitingListEntry: waiting, activeOfferCancelled: false };
  if (!['waiting', 'offered'].includes(waiting.status)) return { ok: false, code: "WAITING_LIST_ENTRY_INACTIVE" };
  const before = { status: waiting.status };
  const offer = state.waitingListOffers.find((item) => item.waitingListId === waiting.id && item.status === "offered");
  if (offer) {
    finishOffer(state, offer, "cancelled", actor, at, { reason: "waiting_list_withdrawal", returnedToWaiting: false });
    supersedeWaitingOfferEmail(state, offer, at);
  }
  waiting.status = "withdrawn";
  waiting.withdrawnAt = iso(at);
  recordAudit(state, actor, "waiting_list_withdrawn", waiting.id, before, { status: "withdrawn", reason: reasonResult.reason, activeOfferCancelled: Boolean(offer) }, at);
  return { ok: true, duplicate: false, waitingListEntry: waiting, activeOfferCancelled: Boolean(offer) };
}

export function expireWaitingListOffers(state, actor, at = new Date()) {
  const expired = state.waitingListOffers.filter((item) => item.status === "offered" && new Date(item.expiresAt) <= new Date(at));
  for (const offer of expired) {
    finishOffer(state, offer, "expired", actor, at);
    supersedeWaitingOfferEmail(state, offer, at);
  }
  return { ok: true, expired: expired.length, capacity: capacitySummary(state) };
}

export function declineWaitingListOffer(state, offerId, actor = { actorType: "runner" }, at = new Date()) {
  const offer = state.waitingListOffers.find((item) => item.id === offerId && item.status === "offered");
  if (!offer) return { ok: false, code: "OFFER_NOT_ACTIVE" };
  finishOffer(state, offer, "declined", actor, at);
  supersedeWaitingOfferEmail(state, offer, at);
  return { ok: true, capacity: capacitySummary(state) };
}

export function acceptWaitingListOffer(state, invitationToken, input, at = new Date()) {
  const checked = authorizePrivateInvitation(state, invitationToken, { kind: "waiting_list_offer", at, allowDevelopmentTest: true });
  if (!checked.ok) return checked;
  const offer = state.waitingListOffers.find((item) => item.invitationId === checked.invitation.id && item.status === "offered");
  if (!offer || new Date(offer.expiresAt) <= new Date(at)) return { ok: false, code: "OFFER_NOT_ACTIVE" };
  const waiting = state.waitingList.find((item) => item.id === offer.waitingListId);
  if (!waiting || String(input.runner?.email ?? "").trim().toLowerCase() !== waiting.email) return { ok: false, code: "WAITING_LIST_EMAIL_MISMATCH" };
  const errors = validateProductionRunner(input.runner ?? {}, { raceDate: state.event.raceDate, under18EntriesEnabled: state.event.under18EntriesEnabled !== false });
  if (Object.keys(errors).length) return { ok: false, code: "VALIDATION_ERROR", errors };
  const declarationCheck = validateDeclarationInput(state, input.declaration);
  if (!declarationCheck.ok) return declarationCheck;
  const under18Check = validateUnder18Declaration(state, input.runner, input.declaration);
  if (!under18Check.ok) return under18Check;
  const consumed = authorizePrivateInvitation(state, invitationToken, { kind: "waiting_list_offer", at, consume: true, allowDevelopmentTest: true });
  if (!consumed.ok) return consumed;
  const { emergencyContactName, emergencyContactPhone, ...runnerInput } = input.runner;
  const runner = storeRunner(state, runnerInput);
  // The active offer already reserves this place, so convert that reservation atomically.
  offer.status = "accepted"; offer.completedAt = iso(at);
  waiting.status = "accepted";
  const pricing = calculateEntryPrice(state.event, runnerInput);
  runner.wfraDiscountApplied = pricing.wfraDiscountApplied;
  const registration = {
    id: shortId("reg"), eventId: state.event.id, environment: state.environment, runnerId: runner.id,
    entryStatus: "active", placeStatus: "payment_reserved", raceNumber: null,
    declarationStatus: "complete", declarationCompletionMethod: "digital_during_entry",
    priceActuallyChargedPence: pricing.priceActuallyChargedPence, pricing,
    createdAt: iso(at), updatedAt: iso(at), deletedAt: null
  };
  registration.testReference = registrationReference(registration, state.environment);
  state.registrations.push(registration);
  state.emergencyContacts ??= [];
  state.emergencyContacts.push({ id: shortId("emergency"), registrationId: registration.id, name: String(emergencyContactName).trim(), phone: String(emergencyContactPhone).trim(), deleteAfterEvent: true });
  state.payments.push({ id: shortId("payment"), registrationId: registration.id, status: "not_configured", provider: null, externalCall: false, ...pricing, createdAt: iso(at) });
  recordAudit(state, { actorType: "runner" }, "waiting_list_offer_accepted", offer.id, null, { registrationId: registration.id }, at);
  recordAudit(state, { actorType: "runner" }, "registration_created", registration.id, null, { placeStatus: registration.placeStatus }, at);
  recordDeclaration(state, { ...input.declaration, registrationId: registration.id }, at);
  const managementToken = issueManagementToken(state, registration.id, { actorType: "system" }, at).token;
  return { ok: true, registration, managementToken, pricing };
}

export function recordDeclaration(state, input, at = new Date()) {
  const registration = state.registrations.find((item) => item.id === input.registrationId && activeRegistration(item));
  if (!registration) return { ok: false, code: "NOT_FOUND" };
  const declarationCheck = validateDeclarationInput(state, input);
  if (!declarationCheck.ok) return declarationCheck;
  const runner = state.runners.find((item) => item.id === registration.runnerId);
  if (!runner) return { ok: false, code: "NOT_FOUND" };
  const under18Check = validateUnder18Declaration(state, runner, input);
  if (!under18Check.ok) return under18Check;
  const declaration = { id: shortId("declaration"), registrationId: registration.id, runnerId: registration.runnerId, declarationIdentifier: input.declarationIdentifier, declarationVersion: input.declarationVersion, accepted: true, typedFullName: String(input.typedFullName).trim(), signatoryRole: input.signatoryRole, acceptedAt: iso(at) };
  state.declarations.push(declaration);
  recordAudit(state, { actorType: "runner" }, "declaration_accepted", registration.id, null, { declarationIdentifier: declaration.declarationIdentifier, declarationVersion: declaration.declarationVersion }, at);
  return { ok: true, declaration };
}

export function issueManagementToken(state, registrationId, actor = { actorType: "system" }, at = new Date(), { replaceExisting = true } = {}) {
  const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
  if (!registration) return { ok: false, code: "NOT_FOUND" };
  const existingTokens = state.managementTokens.filter((item) => item.registrationId === registrationId && !item.invalidatedAt);
  if (replaceExisting) for (const token of existingTokens) token.invalidatedAt = iso(at);
  const value = opaqueToken();
  const token = { id: shortId("management"), registrationId, tokenHash: hashToken(value), issuedAt: iso(at), expiresAt: managementTokenExpiry(at), invalidatedAt: null };
  state.managementTokens.push(token);
  recordAudit(state, actor, "management_token_issued", registrationId, null, { replacedPriorToken: replaceExisting && existingTokens.length > 0, preservedPriorToken: !replaceExisting && existingTokens.length > 0 }, at);
  return { ok: true, token: value, tokenId: token.id, expiresAt: token.expiresAt };
}

export function amendRunner(state, managementToken, changes, { actor = { actorType: "runner" }, at = new Date(), organiserOverride = false } = {}) {
  const stored = state.managementTokens.find((item) => item.tokenHash === hashToken(managementToken));
  if (!stored && !organiserOverride) return { ok: false, code: "MANAGEMENT_TOKEN_INVALID" };
  if (stored && (stored.invalidatedAt || managementTokenIsExpired(stored, at)) && !organiserOverride) return { ok: false, code: "MANAGEMENT_TOKEN_EXPIRED" };
  if (organiserOverride && !organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const registrationId = stored?.registrationId ?? changes.registrationId;
  const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
  const runner = state.runners.find((item) => item.id === registration?.runnerId);
  if (!registration || !runner) return { ok: false, code: "NOT_FOUND" };
  const transferCutoff = state.event.transferCutoffUtc ?? state.event.transferRefundCutoffUtc;
  const beforeCutoff = new Date(at) <= new Date(transferCutoff);
  const identityFields = ["firstName", "lastName"];
  if (!organiserOverride && !beforeCutoff && identityFields.some((field) => changes[field] !== undefined && changes[field] !== runner[field])) return { ok: false, code: "NAME_LOCKED_AFTER_CUTOFF" };
  const allowed = ["firstName", "lastName", "email", "phone", "addressLine1", "addressLine2", "city", "postcode", "dateOfBirth", "raceCategory", "club", "wfraMember", "wfraMembershipNumber", "emergencyContactName", "emergencyContactPhone"];
  const changedFields = allowed.filter((field) => changes[field] !== undefined && changes[field] !== runner[field]);
  for (const field of changedFields) runner[field] = typeof changes[field] === "string" ? changes[field].trim() : changes[field];
  const ownershipChanged = ["firstName", "lastName", "email"].some((field) => changedFields.includes(field));
  recordAudit(state, actor, organiserOverride ? "organiser_override" : ownershipChanged ? "entry_transferred" : "runner_details_amended", registration.id, null, { fields: changedFields }, at);
  if (ownershipChanged) return { ok: true, runner, replacementManagementToken: issueManagementToken(state, registration.id, actor, at).token };
  return { ok: true, runner, replacementManagementToken: null };
}

export function assignPhase3RaceNumber(state, registrationId, raceNumber, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
  const number = Number(raceNumber);
  if (!registration || !Number.isInteger(number) || number < 1 || number > 999) return { ok: false, code: "INVALID_RACE_NUMBER" };
  if (state.registrations.some((item) => item.id !== registrationId && !item.deletedAt && item.raceNumber === number)) return { ok: false, code: "DUPLICATE_RACE_NUMBER" };
  const before = registration.raceNumber;
  registration.raceNumber = number;
  recordAudit(state, actor, before == null ? "race_number_assigned" : "race_number_changed", registrationId, { raceNumber: before }, { raceNumber: number }, at);
  return { ok: true, registration };
}

export function removePhase3RaceNumber(state, registrationId, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const registration = state.registrations.find((item) => item.id === registrationId && activeRegistration(item));
  if (!registration || registration.raceNumber == null) return { ok: false, code: "NO_RACE_NUMBER" };
  const before = registration.raceNumber;
  registration.raceNumber = null;
  recordAudit(state, actor, "race_number_removed", registrationId, { raceNumber: before }, { raceNumber: null }, at);
  return { ok: true, releasedRaceNumber: before };
}

export function withdrawRegistration(state, registrationId, actor = { actorType: "runner" }, at = new Date(), { reason = null } = {}) {
  const registration = state.registrations.find((item) => item.id === registrationId && !item.deletedAt);
  if (!registration) return { ok: false, code: "NOT_FOUND" };
  if (registration.entryStatus === "withdrawn") return { ok: true, duplicate: true, registration };
  if (!activeRegistration(registration)) return { ok: false, code: "ENTRY_INACTIVE" };
  const raceStart = state.event.raceStartUtc ?? PHASE3_EVENT.raceStartUtc;
  if (!organiser(actor) && new Date(at) >= new Date(raceStart)) return { ok: false, code: "WITHDRAWAL_RACE_STARTED" };
  const payment = state.payments.find((item) => item.registrationId === registration.id || item.registrationIds?.includes(registration.id));
  if ((!hasWaivedEntryFee(registration) && (payment?.status !== "paid" || payment.refundedRegistrationIds?.includes(registration.id))) ||
    registration.placeStatus !== "confirmed") return { ok: false, code: "WITHDRAWAL_CONFIRMED_ENTRY_REQUIRED" };
  const before = { entryStatus: registration.entryStatus, placeStatus: registration.placeStatus, raceNumber: registration.raceNumber ?? null };
  registration.entryStatus = "withdrawn";
  registration.placeStatus = "none";
  registration.withdrawnAt = iso(at);
  registration.updatedAt = iso(at);
  recordAudit(state, actor, "entry_withdrawn", registration.id, before, {
    entryStatus: registration.entryStatus,
    placeStatus: registration.placeStatus,
    raceNumber: registration.raceNumber ?? null,
    withdrawnAt: registration.withdrawnAt,
    reason: String(reason ?? "").trim() || null
  }, at);
  return { ok: true, duplicate: false, registration };
}

export function requestRefund(state, registrationId, actor = { actorType: "runner" }, at = new Date()) {
  const refundCutoff = state.event.refundCutoffUtc ?? state.event.transferRefundCutoffUtc;
  if (new Date(at) > new Date(refundCutoff) && !organiser(actor)) return { ok: false, code: "REFUND_CUTOFF_PASSED" };
  const registration = state.registrations.find((item) => item.id === registrationId && !item.deletedAt && (activeRegistration(item) || item.entryStatus === "withdrawn"));
  if (!registration) return { ok: false, code: "NOT_FOUND" };
  const request = { id: shortId("refund"), registrationId, status: "requested", requestedAt: iso(at), decidedAt: null, refundedAt: null, placeReleasedAt: null };
  state.refundRequests.push(request);
  recordAudit(state, actor, "refund_requested", registrationId, null, { refundRequestId: request.id }, at);
  return { ok: true, request };
}

export function decideRefund(state, refundRequestId, decision, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  if (!["approved", "rejected"].includes(decision)) return { ok: false, code: "INVALID_REFUND_DECISION" };
  const request = state.refundRequests.find((item) => item.id === refundRequestId && item.status === "requested");
  if (!request) return { ok: false, code: "NOT_FOUND" };
  request.status = decision; request.decidedAt = iso(at);
  recordAudit(state, actor, `refund_${decision}`, request.registrationId, { status: "requested" }, { status: decision }, at);
  return { ok: true, request };
}

export function markRefunded(state, refundRequestId, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const request = state.refundRequests.find((item) => item.id === refundRequestId && item.status === "approved");
  if (!request) return { ok: false, code: "REFUND_NOT_APPROVED" };
  request.status = "refunded"; request.refundedAt = iso(at);
  recordAudit(state, actor, "refunded", request.registrationId, { status: "approved" }, { status: "refunded" }, at);
  return { ok: true, request };
}

export function releaseRefundedPlace(state, refundRequestId, actor, at = new Date()) {
  if (!organiser(actor)) return { ok: false, code: "FORBIDDEN" };
  const request = state.refundRequests.find((item) => item.id === refundRequestId && item.status === "refunded");
  const registration = state.registrations.find((item) => item.id === request?.registrationId && !item.deletedAt && (activeRegistration(item) || item.entryStatus === "withdrawn"));
  if (!request || !registration) return { ok: false, code: "NOT_FOUND" };
  if (registration.entryStatus !== "withdrawn") registration.entryStatus = "place_released";
  registration.placeStatus = "none"; request.placeReleasedAt = iso(at);
  recordAudit(state, actor, "place_released", registration.id, null, { refundRequestId }, at);
  return { ok: true, registration };
}

// The processing clock governs delivery, never Stripe's event creation time.
export function communicationAllowed(state, template, at) {
  return beforeRace(state, at) || ["refund_requested", "refund_rejected", "refund_completed"].includes(template);
}

// Financial settlement is independent of admission. Never acquire a place after the start.
export function needsLatePaymentReview(state, registrations, checkoutAt, at) {
  return !beforeRace(state, at) && (!checkoutAt || !beforeRace(state, checkoutAt) ||
    !registrations.length || registrations.some(entry =>
      !entry.createdAt || !beforeRace(state, entry.createdAt) || !["confirmed", "payment_reserved"].includes(entry.placeStatus)));
}
