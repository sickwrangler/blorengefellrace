import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyProductionRuntimeConfiguration, createProductionBootstrap, productionAvailability, validateProductionState } from "../registration/server/production-bootstrap.mjs";
import { createMemoryRepository } from "../registration/server/repositories.mjs";
import { capacitySummary, createNextWaitingListOffer, issuePrivateInvitation, transitionRegistrationState } from "../registration/server/phase3-domain.mjs";
import { authorize as authorizeProduction, staticWebAppActor } from "../registration/server/production-auth.mjs";
import { OrderRegistrationService } from "../registration/server/order-service.mjs";
import { createProductionBackupService, operationalDailyBackupDue, PRODUCTION_BACKUP_POLICY } from "../registration/server/production-backup.mjs";
import { createProductionApi } from "../registration/server/production-api.mjs";
import { ProductionRegistrationService } from "../registration/server/production-service.mjs";
import { Phase3IntegrationService, managementActionEligibility } from "../registration/server/phase3-service.mjs";
import { assertStripeDevelopmentConfiguration, assertStripeProductionConfiguration } from "../registration/server/phase3-integrations.mjs";
import { loadProductionConfiguration } from "../api/src/production-config.mjs";
import { stageRegistrationProduction } from "../scripts/stage-deployment-artifacts.mjs";
import { stageProductionScheduler } from "../scripts/stage-registration-production-scheduler.mjs";
import { createProductionSchedulerHandler } from "../scheduler/src/production-scheduler.mjs";

const organiser = { authenticated: true, role: "organiser", actorType: "entra_organiser", id: "configured-at-deployment" };
const email = { kind: "disabled", externalDelivery: false, async send() { return { delivery: "disabled", externalCall: false }; } };
const env = (extra = {}) => ({ REGISTRATION_ENVIRONMENT: "production", REGISTRATION_STORAGE_ACCOUNT: "stblorengeregprodabc", REGISTRATION_TABLE: "RegistrationProduction", REGISTRATION_EVENT_PARTITION: "blorenge-2026-live", REGISTRATION_TABLE_SAS_TOKEN: "review-only-placeholder", REGISTRATION_PUBLIC_BASE_URL: "https://www.blorengefellrace.cymru", STRIPE_ENABLED: "false", ACS_EMAIL_ENABLED: "false", ...extra });

test("production bootstrap is CLOSED, exact, empty and junior-gated", () => {
  const state = createProductionBootstrap(); assert.equal(validateProductionState(state), state);
  assert.equal(state.environment, "production"); assert.equal(state.registrationState, "CLOSED"); assert.equal(state.phase3RegistrationState, "CLOSED"); assert.equal(state.event.capacity, 120); assert.equal(state.event.entryFeePence, 600); assert.equal(state.event.wfraMemberPricePence, 400); assert.equal(state.event.under18EntriesEnabled, false);
  for (const name of ["registrations", "orders", "payments", "refundRequests", "reservations", "waitingList", "waitingListOffers", "privateInvitations", "scheduledWork"]) assert.deepEqual(state[name], []);
  assert.deepEqual(productionAvailability({ environment: "production", registrationState: "OPEN" }), { available: false, operationalState: "CLOSED" });
});

test("the production junior launch setting is authoritative for existing stored state", () => {
  const stored = createProductionBootstrap({ under18EntriesEnabled: false });
  stored.event.transferCutoffUtc = "2026-10-28T23:59:00.000Z";
  stored.registrations.push({ id: "existing-real-entry" });
  const enabled = applyProductionRuntimeConfiguration(stored, { under18EntriesEnabled: true });
  assert.equal(stored.event.under18EntriesEnabled, false);
  assert.equal(enabled.event.under18EntriesEnabled, true);
  assert.equal(enabled.event.transferCutoffUtc, "2026-11-27T23:59:00.000Z");
  assert.equal(enabled.event.refundCutoffUtc, "2026-10-28T23:59:00.000Z");
  assert.equal(enabled.event.raceStartUtc, "2026-11-28T13:00:00.000Z");
  assert.deepEqual(enabled.registrations, stored.registrations);
  const disabledAgain = applyProductionRuntimeConfiguration(enabled, { under18EntriesEnabled: false });
  assert.equal(disabledAgain.event.under18EntriesEnabled, false);
  assert.deepEqual(disabledAgain.registrations, stored.registrations);
});

test("runtime configuration applies transfer and race-start deadlines to existing persisted entries", () => {
  const stored = createProductionBootstrap();
  stored.event.transferCutoffUtc = "2026-10-28T23:59:00.000Z";
  delete stored.event.raceStartUtc;
  stored.runners.push({ id: "runner_existing", email: "existing@example.com" });
  stored.registrations.push({ id: "registration_existing", runnerId: "runner_existing", entryStatus: "accepted", placeStatus: "confirmed", declarationStatus: "complete", createdAt: "2026-09-28T10:00:00.000Z", updatedAt: "2026-09-28T10:00:00.000Z", deletedAt: null });
  stored.payments.push({ id: "payment_existing", registrationId: "registration_existing", status: "paid" });
  const configured = applyProductionRuntimeConfiguration(stored);
  assert.equal(configured.event.transferCutoffUtc, "2026-11-27T23:59:00.000Z");
  assert.equal(configured.event.refundCutoffUtc, "2026-10-28T23:59:00.000Z");
  assert.equal(configured.event.raceStartUtc, "2026-11-28T13:00:00.000Z");
  assert.equal(managementActionEligibility(configured, configured.registrations[0], { at: new Date("2026-11-01T12:00:00.000Z") }).transfer.available, true);
  assert.equal(managementActionEligibility(configured, configured.registrations[0], { at: new Date("2026-11-28T00:00:00.000Z") }).transfer.code, "TRANSFER_CUTOFF_PASSED");
  assert.equal(managementActionEligibility(configured, configured.registrations[0], { at: new Date("2026-11-28T12:59:59.000Z") }).withdraw.available, true);
  assert.equal(managementActionEligibility(configured, configured.registrations[0], { at: new Date("2026-11-28T13:00:00.000Z") }).withdraw.code, "WITHDRAWAL_RACE_STARTED");
  assert.deepEqual(configured.registrations, stored.registrations);
  assert.deepEqual(configured.payments, stored.payments);
});

test("production configuration rejects environment crossover and permits disabled providers", () => {
  const config = loadProductionConfiguration(env()); assert.equal(config.stripeEnabled, false); assert.equal(config.emailEnabled, false); assert.equal(config.under18EntriesEnabled, false);
  assert.equal(config.storageSasExpiryAt, null);
  assert.equal(loadProductionConfiguration(env({ REGISTRATION_TABLE_SAS_EXPIRES_AT: "2027-01-31T23:59:00Z" })).storageSasExpiryAt, "2027-01-31T23:59:00Z");
  assert.throws(() => loadProductionConfiguration(env({ REGISTRATION_TABLE_SAS_EXPIRES_AT: "not-a-date" })), /expiry metadata/);
  assert.throws(() => loadProductionConfiguration(env({ REGISTRATION_STORAGE_ACCOUNT: "stblorengeregdev2026" })), /development storage/);
  assert.throws(() => loadProductionConfiguration(env({ REGISTRATION_EMAIL_SAFE_RECIPIENTS: "configured-elsewhere" })), /forbidden/);
  assert.throws(() => loadProductionConfiguration(env({ REGISTRATION_STATE: "OPEN" })), /cannot open/);
  assert.throws(() => loadProductionConfiguration(env({ STRIPE_SECRET_KEY: ["sk", "live", "placeholder"].join("_") })), /disabled/);
});

test("Stripe configuration keeps live and sandbox modes separated", () => {
  const liveKey = ["sk", "live", "placeholder"].join("_"); const testKey = ["sk", "test", "placeholder"].join("_"); const webhook = ["whsec", "placeholder"].join("_");
  assert.deepEqual(assertStripeProductionConfiguration({ environment: "production", secretKey: liveKey, webhookSecret: webhook }), { mode: "live" });
  assert.throws(() => assertStripeProductionConfiguration({ environment: "production", secretKey: testKey, webhookSecret: webhook }), /live secret/);
  assert.throws(() => assertStripeDevelopmentConfiguration({ environment: "development", secretKey: liveKey, webhookSecret: webhook }), /forbidden/);
});

test("under-18 launch gate blocks only 16/17 production runners", async () => {
  const state = createProductionBootstrap(); transitionRegistrationState(state, "OPEN", organiser);
  const repository = createMemoryRepository(state); const orders = new OrderRegistrationService({ repository, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru" });
  const created = await orders.createOrder({ purchaserEmail: "purchaser@example.com" }); assert.equal(created.ok, true);
  const runner = { firstName: "Junior", lastName: "Runner", email: "junior@example.com", phone: "07000 000000", addressLine1: "1 Hill Road", city: "Town", postcode: "NP7 0AA", raceCategory: "Female", dateOfBirth: "2010-01-01", club: "", wfraMember: false, emergencyContactName: "Adult Contact", emergencyContactPhone: "07000 000001", acceptTerms: true, acceptPrivacy: true };
  const blocked = await orders.addRunner(created.orderToken, { runner, declarationMode: "later" }); assert.equal(blocked.errors.dateOfBirth, "Entries for runners aged 16 or 17 are not currently enabled.");
  runner.dateOfBirth = "1990-01-01"; const adult = await orders.addRunner(created.orderToken, { runner: { ...runner, email: "adult@example.com" }, declarationMode: "later" }); assert.equal(adult.ok, true);
});

test("production API omits development routes and protects aggregate storage diagnostics", async () => {
  const repository = createMemoryRepository(createProductionBootstrap()); const integrations = new Phase3IntegrationService({ repository, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru", environment: "production" }); const service = new ProductionRegistrationService({ repository, emailAdapter: email }); const api = createProductionApi({ service, phase3Integrations: integrations, repository });
  const call = (method, pathname, extra = {}) => api({ method, pathname, hostname: "www.blorengefellrace.cymru", ...extra });
  for (const pathname of ["/api/v2/organiser/reset", "/api/v2/organiser/import/synthetic", "/api/v2/registrations/x/mock-payment"]) assert.equal((await call("POST", pathname)).status, 404);
  assert.equal((await call("GET", "/api/v2/organiser/snapshot")).status, 403);
  assert.equal((await call("GET", "/api/v2/organiser/storage-metrics")).status, 403);
  assert.equal((await call("POST", "/api/v4/orders", { body: { purchaserEmail: "runner@example.com" } })).body.code, "REGISTRATION_NOT_ACCEPTING");

  const storageMetrics = { chunkCount: 2, totalEncodedCharacters: 42_000, largestChunkCharacters: 30_000, estimatedEntityBytes: 86_000, entityPropertyCount: 10, storageHeadroomPercent: 10.94, storageHeadroomLevel: "healthy" };
  const protectedApi = createProductionApi({ service, phase3Integrations: integrations, repository, storageDiagnostics: async () => storageMetrics });
  const principal = Buffer.from(JSON.stringify({ userId: "configured-at-deployment", userRoles: ["authenticated", "organiser"] })).toString("base64");
  const diagnostic = await protectedApi({ method: "GET", pathname: "/api/v2/organiser/storage-metrics", hostname: "www.blorengefellrace.cymru", headers: { "x-ms-client-principal": principal } });
  assert.deepEqual(diagnostic.body, { ok: true, metrics: storageMetrics });
});

test("full production registration accepts minimal waiting-list joins and reports the queue", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-13T12:00:00Z") });
  const state = createProductionBootstrap(); transitionRegistrationState(state, "OPEN", organiser);
  for (let number = 1; number <= state.event.capacity; number += 1) state.registrations.push({ id: `registration_${number}`, entryStatus: "accepted", placeStatus: "confirmed" });
  const repository = createMemoryRepository(state);
  const integrations = new Phase3IntegrationService({ repository, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru", environment: "production" });
  const service = new ProductionRegistrationService({ repository, emailAdapter: email });
  const api = createProductionApi({ service, phase3Integrations: integrations, repository });
  const joined = await api({ method: "POST", pathname: "/api/v3/waiting-list/join", hostname: "www.blorengefellrace.cymru", body: { firstName: "Alys", lastName: "Runner", email: "alys@example.com", phone: "must-not-store" } });
  assert.equal(joined.status, 201); assert.equal(joined.body.ok, true);
  const stored = await repository.read();
  assert.deepEqual(Object.keys(stored.waitingList[0]).sort(), ["email", "firstName", "id", "joinedAt", "lastName", "sequence", "status"]);
  const status = await api({ method: "GET", pathname: "/api/v2/registration/status", hostname: "www.blorengefellrace.cymru" });
  assert.deepEqual({ accepted: status.body.accepted, capacity: status.body.capacity, remaining: status.body.remaining, waiting: status.body.waiting }, { accepted: 120, capacity: 120, remaining: 0, waiting: 1 });
  const duplicate = await api({ method: "POST", pathname: "/api/v3/waiting-list/join", hostname: "www.blorengefellrace.cymru", body: { firstName: "Alys", lastName: "Runner", email: "ALYS@example.com" } });
  assert.equal(duplicate.body.ok, true); assert.equal(duplicate.body.duplicate, true); assert.equal((await repository.read()).waitingList.length, 1);

  let offerToken;
  await repository.transaction((current) => {
    current.registrations.pop();
    const offered = createNextWaitingListOffer(current, organiser, new Date());
    assert.equal(offered.ok, true); offerToken = offered.token; return { ok: true };
  });
  const runner = { firstName: "Alys", lastName: "Runner", email: "alys@example.com", phone: "07700 900123", addressLine1: "1 Example Street", addressLine2: "", city: "Abergavenny", postcode: "NP7 5AA", raceCategory: "Female", dateOfBirth: "1990-06-15", club: "Example Harriers", wfraMember: false, wfraMembershipNumber: "", emergencyContactName: "Contact Example", emergencyContactPhone: "07700 900456", acceptTerms: true, acceptPrivacy: true };
  const declaration = { declarationIdentifier: state.event.declaration.identifier, declarationVersion: state.event.declaration.version, accepted: true, typedFullName: "Alys Runner", signatoryRole: "Competitor" };
  const mismatch = await api({ method: "POST", pathname: "/api/v3/waiting-list/accept", hostname: "www.blorengefellrace.cymru", headers: { "x-private-invitation": offerToken }, body: { runner: { ...runner, email: "other@example.com" }, declaration } });
  assert.equal(mismatch.body.code, "WAITING_LIST_EMAIL_MISMATCH");
  const accepted = await api({ method: "POST", pathname: "/api/v3/waiting-list/accept", hostname: "www.blorengefellrace.cymru", headers: { "x-private-invitation": offerToken }, body: { runner, declaration } });
  assert.equal(accepted.status, 201); assert.equal(accepted.body.ok, true); assert.ok(accepted.body.managementToken);
  const final = await repository.read();
  assert.equal(final.waitingList[0].status, "accepted"); assert.equal(final.waitingListOffers[0].status, "accepted");
  assert.deepEqual(capacitySummary(final), { capacity: 120, confirmed: 119, paymentReserved: 1, offerReserved: 0, reserved: 120, remaining: 0, waiting: 0 });
});

test("PRIVATE_LIVE exposes only the public waiting list for a race that has filled or opened", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-13T12:00:00Z") });
  const state = createProductionBootstrap();
  transitionRegistrationState(state, "PRIVATE_LIVE", organiser);
  const repository = createMemoryRepository(state);
  const integrations = new Phase3IntegrationService({ repository, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru", environment: "production" });
  const service = new ProductionRegistrationService({ repository, emailAdapter: email });
  const api = createProductionApi({ service, phase3Integrations: integrations, repository });
  const request = (method, pathname, body) => api({ method, pathname, body, hostname: "www.blorengefellrace.cymru" });
  const status = async () => (await request("GET", "/api/v2/registration/status")).body;
  const join = () => request("POST", "/api/v3/waiting-list/join", { firstName: "Alys", lastName: "Runner", email: "alys@example.com" });

  assert.equal((await status()).publicWaitingListAvailable, false);
  assert.equal((await join()).body.code, "LINK_UNAVAILABLE");
  assert.equal((await request("POST", "/api/v4/orders", { purchaserEmail: "new@example.com" })).body.code, "LINK_UNAVAILABLE");
  await repository.transaction((current) => {
    for (let number = 1; number <= current.event.capacity; number += 1) {
      current.registrations.push({ id: `registration_${number}`, entryStatus: "accepted", placeStatus: "confirmed" });
    }
    return { ok: true };
  });
  assert.equal((await status()).publicWaitingListAvailable, true);
  assert.equal((await join()).status, 201);
  await repository.transaction((current) => {
    current.registrations.pop();
    return { ok: true };
  });

  const withVacancy = await status();
  assert.equal(withVacancy.remaining, 1);
  assert.equal(withVacancy.publicWaitingListAvailable, true);
  assert.equal(withVacancy.publicRegistrationAvailable, false);
  assert.equal((await join()).body.duplicate, true);
  assert.equal((await request("POST", "/api/v4/orders", { purchaserEmail: "new@example.com" })).body.ok, false);
  assert.equal((await repository.read()).orders.length, 0);

  await repository.transaction((current) => {
    current.waitingList[0].status = "withdrawn";
    transitionRegistrationState(current, "OPEN", organiser);
    transitionRegistrationState(current, "PAUSED", organiser);
    return { ok: true };
  });
  assert.equal((await status()).publicWaitingListAvailable, false);
  assert.equal((await join()).body.code, "REGISTRATION_NOT_ACCEPTING");
  await repository.transaction((current) => transitionRegistrationState(current, "PRIVATE_LIVE", organiser));
  assert.equal((await status()).publicWaitingListAvailable, true);
  assert.equal((await status()).publicRegistrationAvailable, false);
});

test("production Entra authorization requires the literal organiser role", () => {
  const principal = (roles) => Buffer.from(JSON.stringify({ userId: "configured-at-deployment", userRoles: roles })).toString("base64");
  assert.equal(staticWebAppActor({ "x-ms-client-principal": principal(["authenticated", "organiser"]) }).role, "organiser");
  assert.equal(staticWebAppActor({ "x-ms-client-principal": principal(["authenticated"]) }).role, null);
});

test("PRIVATE_LIVE requires a purpose-bound invitation and consumes it only for a valid order", async () => {
  const state = createProductionBootstrap(); transitionRegistrationState(state, "PRIVATE_LIVE", organiser);
  const invitation = issuePrivateInvitation(state, { kind: "registration", expiresAt: "2026-10-02T12:00:00Z" }, organiser, new Date("2026-10-01T12:00:00Z"));
  const repository = createMemoryRepository(state); const orders = new OrderRegistrationService({ repository, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru" });
  assert.equal((await orders.createOrder({ purchaserEmail: "invalid" }, new Date("2026-10-01T12:01:00Z"), invitation.token)).code, "VALIDATION_ERROR");
  assert.equal((await repository.read()).privateInvitations[0].uses, 0);
  assert.equal((await orders.createOrder({ purchaserEmail: "runner@example.com" }, new Date("2026-10-01T12:02:00Z"), invitation.token)).ok, true);
  assert.equal((await repository.read()).privateInvitations[0].uses, 1);
  assert.equal((await orders.createOrder({ purchaserEmail: "other@example.com" }, new Date("2026-10-01T12:03:00Z"), invitation.token)).code, "LINK_UNAVAILABLE");
});

test("CLOSED Stripe proof invitations are organiser-only, short-lived and single-use", async () => {
  const at = new Date("2026-10-01T12:00:00Z");
  const repository = createMemoryRepository(createProductionBootstrap());
  const disabled = new ProductionRegistrationService({ repository, emailAdapter: email, stripeMode: "disabled" });
  assert.equal((await disabled.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z" }, at)).code, "PROVIDER_PROOF_UNAVAILABLE");

  const externalEmail = new ProductionRegistrationService({ repository, emailAdapter: { ...email, externalDelivery: true }, stripeMode: "live" });
  assert.equal((await externalEmail.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z" }, at)).code, "PROVIDER_PROOF_UNAVAILABLE");

  const nonEmptyState = createProductionBootstrap(); nonEmptyState.waitingList.push({ id: "existing_record" });
  const nonEmpty = new ProductionRegistrationService({ repository: createMemoryRepository(nonEmptyState), emailAdapter: email, stripeMode: "live" });
  assert.equal((await nonEmpty.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z" }, at)).code, "PROVIDER_PROOF_REQUIRES_EMPTY_BASELINE");

  const live = new ProductionRegistrationService({ repository, emailAdapter: email, stripeMode: "live" });
  assert.equal((await live.createPrivateInvitation({ authenticated: true, role: null }, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z" }, at)).code, "FORBIDDEN");
  assert.equal((await live.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T14:00:01Z" }, at)).code, "PROVIDER_PROOF_EXPIRY_TOO_LONG");

  const created = await live.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z", maximumUses: 99 }, at);
  assert.equal(created.ok, true); assert.equal(created.invitation.maximumUses, 1); assert.equal(created.invitation.tokenHash, undefined);
  assert.equal((await live.inspectPrivateAccess(created.token, "stripe_provider_proof", new Date("2026-10-01T12:01:00Z"))).ok, true);
  assert.equal((await live.inspectPrivateAccess(created.token, "registration", new Date("2026-10-01T12:01:00Z"))).code, "LINK_UNAVAILABLE");
  assert.equal((await live.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:30:00Z" }, at)).code, "PROVIDER_PROOF_ALREADY_ACTIVE");
});

test("one CLOSED provider proof permits exactly one adult standard-price live Checkout", async () => {
  const at = new Date("2026-10-01T12:00:00Z");
  const repository = createMemoryRepository(createProductionBootstrap());
  const stripeCalls = [];
  const stripeGateway = {
    mode: "live",
    async createOrderCheckoutSession(input) {
      stripeCalls.push(input);
      return { id: "cs_live_provider_proof", url: "https://checkout.stripe.com/provider-proof", expiresAt: "2026-10-01T12:30:00Z" };
    }
  };
  const service = new ProductionRegistrationService({ repository, emailAdapter: email, stripeMode: "live" });
  const invitation = await service.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z" }, at);
  const orders = new OrderRegistrationService({ repository, stripeGateway, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru" });

  assert.equal((await orders.createOrder({ purchaserEmail: "proof@example.com" }, at)).code, "REGISTRATION_NOT_ACCEPTING");
  assert.equal((await orders.createOrder({ purchaserEmail: "invalid" }, at, invitation.token)).code, "VALIDATION_ERROR");
  assert.equal((await repository.read()).privateInvitations[0].uses, 0);

  const created = await orders.createOrder({ purchaserEmail: "proof@example.com" }, at, invitation.token);
  assert.equal(created.ok, true); assert.equal(created.order.runnerCount, 0); assert.equal(created.order.providerProof, true);
  assert.equal((await orders.getOrder(created.orderToken)).order.providerProof, true);
  assert.equal((await repository.read()).privateInvitations[0].uses, 1);
  assert.equal((await orders.createOrder({ purchaserEmail: "second@example.com" }, at, invitation.token)).code, "REGISTRATION_NOT_ACCEPTING");

  const baseRunner = { firstName: "Provider", lastName: "Proof", email: "proof@example.com", phone: "07700 900123", addressLine1: "1 Example Street", addressLine2: "", city: "Abergavenny", postcode: "NP7 5AA", raceCategory: "Female", dateOfBirth: "1990-06-15", club: "Example Harriers", wfraMember: false, wfraMembershipNumber: "", emergencyContactName: "Contact Example", emergencyContactPhone: "07700 900456", acceptTerms: true, acceptPrivacy: true };
  assert.equal((await orders.addRunner(created.orderToken, { runner: { ...baseRunner, wfraMember: true, wfraMembershipNumber: "WFRA-PROOF" }, declarationMode: "later" }, at)).code, "PROVIDER_PROOF_REQUIREMENTS");
  const added = await orders.addRunner(created.orderToken, { runner: baseRunner, declarationMode: "later" }, at);
  assert.equal(added.ok, true); assert.equal(added.order.totalPence, 600);
  assert.equal((await orders.addRunner(created.orderToken, { runner: { ...baseRunner, email: "extra@example.com" }, declarationMode: "later" }, at)).code, "PROVIDER_PROOF_REQUIREMENTS");

  const checkout = await orders.checkout(created.orderToken, at);
  assert.equal(checkout.ok, true); assert.equal(checkout.totalPence, 600);
  assert.deepEqual(stripeCalls[0].runnerPricesPence, [600]); assert.match(checkout.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);
  const final = await repository.read();
  assert.equal(final.registrationState, "CLOSED"); assert.equal(final.phase3RegistrationState, "CLOSED");
  assert.equal(capacitySummary(final).remaining, 119); assert.equal(final.orders[0].providerProof, true);
  assert.equal((await service.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:30:00Z" }, at)).code, "PROVIDER_PROOF_ALREADY_USED");
  assert.equal((await service.revokePrivateInvitation(organiser, invitation.invitation.id, at)).ok, true);
  assert.equal((await service.privateInvitations(organiser)).invitations[0].status, "Revoked");
});

test("organiser can request only the exact paid CLOSED production provider-proof refund", async () => {
  const at = new Date("2026-10-01T12:00:00Z");
  const repository = createMemoryRepository(createProductionBootstrap());
  const stripeGateway = {
    mode: "live",
    async createOrderCheckoutSession() { return { id: "cs_live_refund_proof", url: "https://checkout.stripe.com/provider-proof", expiresAt: "2026-10-01T12:30:00Z" }; }
  };
  const service = new ProductionRegistrationService({ repository, emailAdapter: email, stripeMode: "live" });
  const invitation = await service.createPrivateInvitation(organiser, { kind: "stripe_provider_proof", expiresAt: "2026-10-01T13:00:00Z" }, at);
  const integrations = new Phase3IntegrationService({ repository, stripeGateway, emailAdapter: email, publicBaseUrl: "https://www.blorengefellrace.cymru", environment: "production" });
  const created = await integrations.orders.createOrder({ purchaserEmail: "proof@example.com" }, at, invitation.token);
  const runner = { firstName: "Provider", lastName: "Proof", email: "proof@example.com", phone: "07700 900123", addressLine1: "1 Example Street", addressLine2: "", city: "Abergavenny", postcode: "NP7 5AA", raceCategory: "Female", dateOfBirth: "1990-06-15", club: "Example Harriers", wfraMember: false, wfraMembershipNumber: "", emergencyContactName: "Contact Example", emergencyContactPhone: "07700 900456", acceptTerms: true, acceptPrivacy: true };
  const added = await integrations.orders.addRunner(created.orderToken, { runner, declarationMode: "later" }, at);
  await integrations.orders.checkout(created.orderToken, at);
  const paid = await integrations.orders.webhook({ id: "evt_live_refund_proof", type: "checkout.session.completed", data: { object: { id: "cs_live_refund_proof", payment_intent: "pi_live_refund_proof", amount_total: 600, currency: "gbp", payment_status: "paid" } } }, at);
  assert.equal(paid.ok, true);

  const registrationId = added.order.registrations[0].id;
  assert.equal((await integrations.requestProviderProofRefund({ authenticated: true, role: null }, registrationId, at)).code, "FORBIDDEN");
  const requested = await integrations.requestProviderProofRefund(organiser, registrationId, at);
  assert.equal(requested.ok, true); assert.equal(requested.request.status, "requested");
  const duplicate = await integrations.requestProviderProofRefund(organiser, registrationId, at);
  assert.equal(duplicate.ok, true); assert.equal(duplicate.duplicate, true); assert.equal(duplicate.request.id, requested.request.id);
  const final = await repository.read();
  assert.equal(final.registrationState, "CLOSED"); assert.equal(final.phase3RegistrationState, "CLOSED"); assert.equal(final.refundRequests.length, 1);
  assert.equal(final.auditEvents.some((event) => event.action === "refund_requested" && event.subjectId === registrationId), true);
});

test("production scheduler is harmless while CLOSED and empty", async () => {
  const service = { async runScheduledWork(actor) {
    assert.equal(authorizeProduction(actor, "manage"), true);
    return { ok: true, reminders: 0, expiredOffers: 0, expiredPayments: 0, availablePlaceReleased: false };
  } };
  const handler = createProductionSchedulerHandler({ service, environment: env(), clock: () => new Date("2026-10-01T12:00:00Z"), logger: { log() {}, error() {} } });
  const result = await handler(); assert.equal(result.ok, true); assert.equal(result.reminders, 0); assert.equal(result.expiredOffers, 0);
  assert.equal(result.emailRecovery.status, "disabled");
});

test("production scheduler recovery is explicit and tightly bounded", async () => {
  const calls = [];
  const service = {
    async runScheduledWork() { return { ok: true, reminders: 0, expiredOffers: 0, expiredPayments: 0, availablePlaceReleased: false }; },
    async runScheduledConfirmationRecovery(actor, options) { calls.push({ actor, options }); return { ok: true, status: "active", sent: 4, remaining: 35 }; }
  };
  const handler = createProductionSchedulerHandler({ service, environment: env({ REGISTRATION_EMAIL_RECOVERY_ENABLED: "true", REGISTRATION_EMAIL_RECOVERY_BATCH_SIZE: "4" }), clock: () => new Date("2026-10-01T12:00:00Z"), logger: { log() {}, error() {} } });
  const result = await handler(); assert.equal(result.emailRecovery.sent, 4); assert.equal(calls.length, 1);
  assert.equal(authorizeProduction(calls[0].actor, "manage"), true); assert.deepEqual(calls[0].options, { maxMessages: 4 });
  assert.throws(() => createProductionSchedulerHandler({ service, environment: env({ REGISTRATION_EMAIL_RECOVERY_ENABLED: "yes" }) }), /explicitly true or false/);
  assert.throws(() => createProductionSchedulerHandler({ service, environment: env({ REGISTRATION_EMAIL_RECOVERY_BATCH_SIZE: "5" }) }), /integer from 1 to 4/);
});

test("production scheduler surfaces a paused recovery campaign as a failed invocation", async () => {
  const service = {
    async runScheduledWork() { return { ok: true, reminders: 0, expiredOffers: 0, expiredPayments: 0, availablePlaceReleased: false }; },
    async runScheduledConfirmationRecovery() { return { ok: false, status: "paused", sent: 0, code: "EMAIL_DELIVERY_FAILED" }; }
  };
  const handler = createProductionSchedulerHandler({ service, environment: env({ REGISTRATION_EMAIL_RECOVERY_ENABLED: "true" }), clock: () => new Date("2026-10-01T12:00:00Z"), logger: { log() {}, error() {} } });
  await assert.rejects(handler(), /recovery paused/);
});

test("production artifacts are exact and physically exclude browser test controls", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "blorenge-production-package-"));
  try {
    const artifact = stageRegistrationProduction({ outputRoot: path.join(root, "site") }); const scheduler = stageProductionScheduler({ targetRoot: path.join(root, "scheduler") });
    assert.equal(artifact.appFiles.includes("registration/prototype-client.mjs"), false); assert.equal(artifact.appFiles.includes("registration/preview-repository.mjs"), false); assert.equal(artifact.apiFiles.includes("src/functions/registration.mjs"), false); assert.ok(scheduler.includes("src/functions/registration-production-scheduler.mjs"));
    for (const file of ["recce.html", "kit-swap.html", "images/generated/photos/kit-swap-volunteers.jpg"]) assert.ok(artifact.appFiles.includes(file));
    for (const illustration of ["images/kitswap.png", "images/litterpickwalk.png"]) assert.equal(artifact.appFiles.includes(illustration), false);
    const runnerPage = fs.readFileSync(path.join(root, "site/app/registration/index.html"), "utf8");
    for (const internalPhrase of ["Production ·", "persistent development API", "No entry or payment can be created"]) assert.equal(runnerPage.includes(internalPhrase), false);
    assert.ok(runnerPage.includes("Entries are not yet open. Please check back shortly."));
    const dashboardScript = fs.readFileSync(path.join(root, "site/app/registration/dashboard.mjs"), "utf8");
    for (const required of ["Create controlled proof refund request", "Approve full ${refundKind} refund", "Revoke proof access"]) assert.ok(dashboardScript.includes(required));
    assert.equal(dashboardScript.includes("Stripe sandbox refund"), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("backup snapshots are checksummed and restore is guarded", async () => {
  let state = createProductionBootstrap(); let etag = "etag-1"; const blobs = new Map();
  const stateTransport = { async loadPartition() { return { state: structuredClone(state), etag }; }, async submitTransaction({ after, etag: expected }) { assert.equal(expected, etag); state = structuredClone(after); etag = "etag-2"; } };
  const blobTransport = { async put(name, content) { blobs.set(name, content); }, async get(name) { return blobs.get(name); }, async list() { return [...blobs].map(([name, content]) => { const parsed = JSON.parse(content); return { name, ...parsed }; }); } };
  const backups = createProductionBackupService({ stateTransport, blobTransport, reconcilePayments: async () => true }); const saved = await backups.createSnapshot({ reason: "pre-launch" }); assert.equal((await backups.validateSnapshot(saved.name)).valid, true);
  await assert.rejects(backups.restoreSnapshot(saved.name, {}), /prerequisites/);
  await assert.rejects(backups.restoreSnapshot(saved.name, { confirmation: `RESTORE ${saved.name}`, writesSuspended: true, schedulerSuspended: false }), /prerequisites/);
  assert.equal((await backups.restoreSnapshot(saved.name, { confirmation: `RESTORE ${saved.name}`, writesSuspended: true, schedulerSuspended: true })).restored, true);
});

test("backup policy schedules one daily operational snapshot without embedding deletion", () => {
  const state = createProductionBootstrap(); assert.equal(operationalDailyBackupDue(state, null, new Date("2026-10-01T03:00:00Z")), false);
  transitionRegistrationState(state, "PRIVATE_LIVE", organiser);
  assert.equal(operationalDailyBackupDue(state, null, new Date("2026-10-01T01:59:00Z")), false);
  assert.equal(operationalDailyBackupDue(state, null, new Date("2026-10-01T02:00:00Z")), true);
  assert.equal(operationalDailyBackupDue(state, "2026-10-01T02:00:00Z", new Date("2026-10-01T12:00:00Z")), false);
  assert.equal(operationalDailyBackupDue(state, "2026-10-01T02:00:00Z", new Date("2026-10-02T02:00:00Z")), true);
  assert.equal(PRODUCTION_BACKUP_POLICY.automaticDeletion, false);
});

test("race-day CSV includes confirmed places even when declarations are pending", async () => {
  const state = createProductionBootstrap();
  const cases = [
    { id: "standard", gender: "female", category: "Female" },
    { id: "wait-list-converted", gender: "male", category: "Male / Open" },
    { id: "transfer", gender: undefined, category: "Male / Open", declarationStatus: "pending" },
    { id: "withdrawn", entryStatus: "withdrawn" },
    { id: "waiting", entryStatus: "waiting_list", placeStatus: "waiting" },
    { id: "fee-waived", gender: "open", category: "Male / Open", feeWaived: true, declarationStatus: "pending" },
    { id: "cancelled", entryStatus: "cancelled" },
    { id: "released", entryStatus: "place_released" },
    { id: "refunded", paymentStatus: "refunded" },
    { id: "unpaid", paymentStatus: "processing" }
  ];
  for (const entry of cases) {
    const { id } = entry;
    state.runners.push({ id, firstName: id, lastName: "Synthetic", raceCategory: entry.category, gender: entry.gender, dateOfBirth: "1986-11-28", email: "private@example.invalid" });
    state.registrations.push({
      id, testReference: `TEST-${id}`, runnerId: id,
      entryStatus: entry.entryStatus ?? "accepted", placeStatus: entry.placeStatus ?? "confirmed",
      declarationStatus: entry.declarationStatus ?? "complete",
      ...(entry.feeWaived ? { entryFeeWaiver: { reason: "Synthetic organiser place" } } : {})
    });
    if (!entry.feeWaived) state.payments.push({ registrationId: id, status: entry.paymentStatus ?? "paid" });
  }

  const repository = createMemoryRepository(state);
  const service = new ProductionRegistrationService({ repository, emailAdapter: email });
  const api = createProductionApi({ service, repository });
  const download = (roles) => api({
    method: "GET", pathname: "/api/v2/organiser/export/timing",
    headers: { "x-ms-client-principal": Buffer.from(JSON.stringify({ userRoles: roles })).toString("base64") }
  });
  assert.equal((await download(["authenticated"])).status, 403);
  const legacy = await download(["authenticated", "organiser"]);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.missingGenderCount, 1);
  assert.ok(legacy.body.csv.includes('"TEST-transfer","","transfer","Synthetic","","Male / Open","accepted","successful","","1986-11-28"'));
  await repository.transaction((draft) => { draft.runners.find((runner) => runner.id === "transfer").dateOfBirth = null; });
  const incomplete = await download(["authenticated", "organiser"]);
  assert.equal(incomplete.status, 409);
  assert.deepEqual(incomplete.body.incomplete, [{ reference: "TEST-transfer", fields: ["date of birth"] }]);
  assert.equal((await service.manage(organiser, "transfer", "correct", { dateOfBirth: "1986-11-28" })).ok, true);
  assert.equal((await service.manage(organiser, "transfer", "correct", { gender: "Male / Open" })).code, "INVALID_GENDER");
  assert.equal((await service.manage(organiser, "transfer", "correct", { dateOfBirth: "1986-02-30" })).code, "INVALID_DATE_OF_BIRTH");
  assert.equal((await service.manage(organiser, "transfer", "correct", { gender: "open" })).ok, true);

  const result = await download(["authenticated", "organiser"]);
  assert.equal(result.status, 200);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(result.body.missingGenderCount, 0);
  assert.equal(result.body.csv, [
    '"entry_reference","race_number","first_name","last_name","club","category","entry_status","payment_status","gender","date_of_birth"',
    '"TEST-standard","","standard","Synthetic","","Female","accepted","successful","female","1986-11-28"',
    '"TEST-wait-list-converted","","wait-list-converted","Synthetic","","Male / Open","accepted","successful","male","1986-11-28"',
    '"TEST-transfer","","transfer","Synthetic","","Male / Open","accepted","successful","open","1986-11-28"',
    '"TEST-fee-waived","","fee-waived","Synthetic","","Male / Open","accepted","fee_waived","open","1986-11-28"'
  ].join("\n"));
});
