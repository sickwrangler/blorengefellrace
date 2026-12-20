import assert from "node:assert/strict";
import test from "node:test";
import { createMemoryRepository } from "../registration/server/repositories.mjs";
import { createProductionBootstrap } from "../registration/server/production-bootstrap.mjs";
import { capacitySummary } from "../registration/server/phase3-domain.mjs";
import { createProductionApi } from "../registration/server/production-api.mjs";
import { ProductionRegistrationService } from "../registration/server/production-service.mjs";
import { Phase3IntegrationService } from "../registration/server/phase3-service.mjs";

const firstRunner = {
  email: "replacement@example.com", firstName: "Replacement", lastName: "Runner",
  dateOfBirth: "1990-01-01", raceCategory: "Female", phone: "07700 900231",
  addressLine1: "1 Example Road", city: "Abergavenny", postcode: "NP7 5AA",
  emergencyContactName: "Example Contact", emergencyContactPhone: "07700 900233"
};
const restoreInput = {
  restoreReference: "BFR-ORIGINAL", expectedEmail: firstRunner.email,
  reason: "Refund after transfer", confirmFeeWaiver: true
};
const directEntries = "/api/v4/organiser/direct-entries";

function setup({ existingStartList = 0, signed = false, environment, deliver } = {}) {
  const state = createProductionBootstrap();
  const [runnerId, registrationId] = ["runner_replacement", "registration_released"];
  state.runners.push({ ...firstRunner, id: runnerId });
  state.registrations.push({
    id: registrationId, runnerId, testReference: restoreInput.restoreReference,
    entryStatus: "place_released", placeStatus: "none", declarationStatus: signed ? "complete" : "pending"
  });
  state.payments.push({
    id: "payment_refunded", orderId: "order_group", registrationIds: [registrationId],
    status: "paid", refundedRegistrationIds: [registrationId], refundedAmountPence: 600
  });
  state.refundRequests.push({ id: "refund_original", registrationId, status: "refunded" });
  state.waitingList.push({ id: "waiting_old", email: firstRunner.email, status: "expired", sequence: 1 });
  if (signed) state.declarations.push({
    id: "declaration_current", runnerId, registrationId, accepted: true, completionMethod: "digital_remote",
    declarationIdentifier: state.event.declarationIdentifier, declarationVersion: state.event.declarationVersion
  });
  for (let index = 0; index < existingStartList; index += 1) {
    state.registrations.push({
      id: `existing_${index}`, entryStatus: "active", placeStatus: "confirmed"
    });
  }
  const repository = createMemoryRepository(state);
  const sent = [];
  const emailAdapter = { async send(message) { sent.push(message); return deliver ? deliver(message) : { delivery: "sent", externalCall: false }; } };
  const service = new ProductionRegistrationService({ repository, emailAdapter });
  const phase3Integrations = new Phase3IntegrationService({ repository, emailAdapter, publicBaseUrl: "https://example.com", environment });
  const api = createProductionApi({ service, phase3Integrations, repository });
  const principal = (userRoles) => ({ "x-ms-client-principal": Buffer.from(JSON.stringify({
    userRoles, userId: "test-organiser"
  })).toString("base64") });
  const call = (method, pathname, body, headers = principal(["authenticated", "organiser"])) =>
    api({ method, pathname, body, headers });
  return { state, repository, call, principal, sent, phase3Integrations };
}

test("restoring a refunded transfer creates one quiet confirmed place and retains the refund and signature", async () => {
  const { state, repository, call, sent, phase3Integrations } = setup({ signed: true });
  const response = await call("POST", directEntries, restoreInput);
  assert.equal(response.status, 201);
  assert.equal(response.body.paymentStatus, "fee_waived");
  assert.equal(response.body.declarationStatus, "complete");
  assert.notEqual(response.body.reference, restoreInput.restoreReference);
  const retry = await call("POST", directEntries, restoreInput);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.reference, response.body.reference);

  const after = await repository.read();
  assert.deepEqual(after.payments, state.payments);
  assert.deepEqual(after.refundRequests, state.refundRequests);
  assert.deepEqual(after.registrations[0], state.registrations[0]);
  assert.deepEqual(after.waitingList, state.waitingList);
  assert.equal(after.declarations[1].restoredFromDeclarationId, state.declarations[0].id);
  assert.equal(after.auditEvents.filter((event) => event.action === "entry_fee_waived").length, 1);
  assert.equal(capacitySummary(after).confirmed, 1);
  const startList = await call("GET", "/api/v4/start-list");
  assert.deepEqual(startList.body.entries.map((item) => item.runnerName), ["Replacement Runner"]);
  const snapshot = await call("GET", "/api/v2/organiser/snapshot");
  assert.equal(snapshot.body.state.registrations[1].clearedToStart, true);
  await phase3Integrations.orders.runScheduledWork(new Date("2026-11-26T12:00:00Z"));
  assert.deepEqual(sent, []);
});

test("authorised direct admission and withdrawal check identity and capacity at write time", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-13T12:00:00Z") });
  const { repository, call, principal, sent } = setup({ existingStartList: 119 });
  const add = { runner: firstRunner, reason: "Organiser decision", confirmFeeWaiver: true };
  assert.equal((await call("POST", directEntries, add, principal(["authenticated"]))).status, 403);
  assert.equal((await call("POST", directEntries, { ...add, confirmFeeWaiver: false })).body.code, "FEE_WAIVER_CONFIRMATION_REQUIRED");
  assert.equal((await call("POST", directEntries, { ...restoreInput, expectedEmail: "different@example.com" })).body.code, "RESTORE_ENTRY_MISMATCH");

  const results = await Promise.all([
    call("POST", directEntries, add),
    call("POST", directEntries, { ...add, runner: { ...firstRunner, email: "other@example.com" } })
  ]);
  assert.deepEqual(results.map((item) => item.status).sort(), [201, 409]);
  assert.equal(results.find((item) => item.status === 409).body.code, "CAPACITY_FULL");
  assert.deepEqual(sent, []);
  const state = await repository.read();
  const registration = state.registrations.at(-1);
  const email = state.runners.find((runner) => runner.id === registration.runnerId).email;
  const withdraw = `/api/v3/organiser/registrations/${registration.id}/withdraw`;
  const incorrect = await call("POST", withdraw, { expectedEmail: "different@example.com", reason: "Test" });
  assert.equal(incorrect.body.code, "WITHDRAWAL_ENTRY_MISMATCH");
  const withdrawn = await call("POST", withdraw, { expectedEmail: email, reason: "Test" });
  assert.equal(withdrawn.body.registration.entryStatus, "withdrawn");
  const after = await repository.read();
  assert.deepEqual(after.payments, state.payments);
  assert.equal(capacitySummary(after).remaining, 1);
  assert.equal(sent.length, 1);
});

test("editing a confirmed place validates the entire change and rejects stale details", async () => {
  const { repository, call } = setup();
  assert.equal((await call("POST", directEntries, restoreInput)).status, 201);
  const state = await repository.read();
  const registration = state.registrations.at(-1);
  const runner = state.runners.find((item) => item.id === registration.runnerId);
  const correct = `/api/v2/organiser/registrations/${registration.id}/correct`;
  const expected = { runnerId: runner.id, phone: runner.phone, club: runner.club };
  assert.equal((await call("POST", correct, { expected, club: "New club", phone: " " })).body.code, "INVALID_CORRECTION");
  assert.equal((await repository.read()).runners.at(-1).club, runner.club);
  assert.equal((await call("POST", correct, { expected, club: "New club", phone: runner.phone })).body.ok, true);
  assert.equal((await call("POST", correct, { expected, club: "Stale club" })).body.code, "ENTRY_CHANGED");
  assert.equal((await repository.read()).runners.at(-1).club, "New club");
});

test("organiser can transfer a confirmed fee waiver and self-service can transfer it again", async () => {
  const { repository, call, principal, sent, phase3Integrations } = setup({ signed: true });
  assert.equal((await call("POST", directEntries, restoreInput)).status, 201);
  await repository.transaction((state) => { state.registrations.at(-1).raceNumber = 99; });
  const before = await repository.read();
  const registration = before.registrations.at(-1);
  const route = `/api/v4/organiser/registrations/${registration.id}/transfer`;
  const organiserTransfer = phase3Integrations.organiserTransfer.bind(phase3Integrations);
  phase3Integrations.organiserTransfer = (actor, id, input) =>
    organiserTransfer(actor, id, input, new Date("2026-11-27T12:00:00Z"));
  const input = {
    runner: { ...firstRunner, firstName: "Second", email: "second@example.com", gender: "female" },
    expectedRunnerId: registration.runnerId, overrideCutoff: true
  };
  assert.equal((await call("POST", route, input, principal(["authenticated"]))).status, 403);
  assert.equal((await call("POST", route, input)).status, 200);
  assert.equal((await call("POST", route, input)).body.code, "TRANSFER_ENTRY_CHANGED");
  const token = new URLSearchParams(new URL(sent[0].data.managementUrl).hash.slice(1)).get("token");
  const at = new Date("2026-11-27T23:59:00Z");
  assert.equal((await phase3Integrations.managementEntry(token, at)).registration.transferEligible, true);
  assert.equal((await phase3Integrations.transfer(token, {
    runner: { ...input.runner, firstName: "Third", email: "third@example.com" }
  }, at)).ok, true);
  assert.equal((await phase3Integrations.managementEntry(token, at)).code, "MANAGEMENT_TOKEN_EXPIRED");

  const after = await repository.read();
  assert.deepEqual(after.payments, before.payments);
  assert.deepEqual(after.refundRequests, before.refundRequests);
  assert.deepEqual(capacitySummary(after), capacitySummary(before));
  assert.deepEqual(after.registrations.at(-1).entryFeeWaiver, registration.entryFeeWaiver);
  assert.equal(after.registrations.at(-1).raceNumber, 99);
  assert.equal(after.registrations.at(-1).testReference, registration.testReference);
  assert.equal(after.registrations.at(-1).declarationStatus, "pending");
  assert.ok(after.auditEvents.some((event) => event.action === "organiser_entry_transferred"));
  assert.ok(after.auditEvents.some((event) => event.action === "entry_transferred"));
  assert.deepEqual((await call("GET", "/api/v4/start-list")).body.entries.map((entry) => entry.runnerName), ["Third Runner"]);
  const timing = await call("GET", "/api/v2/organiser/export/timing");
  assert.match(timing.body.csv, /"99","Third","Runner"/);
  assert.doesNotMatch(timing.body.csv, /Second|Replacement/);
});

test("production returns committed transfer and withdrawal before trying email and the scheduler retries safely", async () => {
  const at = new Date("2026-11-23T11:00:00Z");
  const actor = { authenticated: true, role: "organiser", actorType: "organiser" };
  let providerAvailable = false;
  const { repository, call, sent, phase3Integrations } = setup({ signed: true, environment: "production", deliver: () =>
    providerAvailable ? { delivery: "sent" } : { delivery: "failed", failureCategory: "throttled" }
  });
  assert.equal((await call("POST", directEntries, restoreInput)).status, 201);
  const before = await repository.read();
  const entry = before.registrations.at(-1);
  const integrations = phase3Integrations;
  const transfer = integrations.organiserTransfer.bind(integrations);
  integrations.organiserTransfer = (actor, id, input) => transfer(actor, id, input, at);
  const withdraw = integrations.organiserWithdraw.bind(integrations);
  integrations.organiserWithdraw = (actor, id, input) => withdraw(actor, id, input, at);
  const replacement = { ...firstRunner, email: "queued@example.com" };
  const transferResponse = await call("POST", `/api/v4/organiser/registrations/${entry.id}/transfer`, {
    runner: replacement, expectedRunnerId: entry.runnerId
  });
  assert.equal(transferResponse.status, 200);
  assert.equal(transferResponse.body.committed, true);
  assert.equal(transferResponse.body.replacementNotification, "queued");
  assert.deepEqual(sent, []);
  const afterTransfer = await repository.read();
  assert.equal(afterTransfer.emailOutbox.filter((item) => item.status === "prepared").length, 2);
  assert.deepEqual(capacitySummary(afterTransfer), capacitySummary(before));

  const firstDelivery = await integrations.runScheduledWork(actor, at);
  assert.equal(firstDelivery.withdrawalNotificationRetries.failed, 2);
  assert.equal((await repository.read()).registrations.at(-1).runnerId, afterTransfer.registrations.at(-1).runnerId);
  providerAvailable = true;
  const retry = await integrations.runScheduledWork(actor, new Date(at.getTime() + 30 * 60_000));
  assert.equal(retry.withdrawalNotificationRetries.sent, 2);
  assert.equal(sent[0].deliveryIdempotencyKey, sent[2].deliveryIdempotencyKey);

  const withdrawal = await call("POST", `/api/v3/organiser/registrations/${entry.id}/withdraw`, {
    expectedRunnerId: afterTransfer.registrations.at(-1).runnerId
  });
  assert.equal(withdrawal.status, 200);
  assert.equal(withdrawal.body.committed, true);
  assert.equal(withdrawal.body.registration.entryStatus, "withdrawn");
  assert.equal(withdrawal.body.notificationDelivery, "queued");
  assert.equal(sent.length, 4);
  const after = await repository.read();
  assert.deepEqual(after.payments, before.payments);
  assert.deepEqual(after.refundRequests, before.refundRequests);
  assert.deepEqual(after.waitingList, before.waitingList);
  assert.equal(capacitySummary(after).confirmed, capacitySummary(before).confirmed - 1);
});
