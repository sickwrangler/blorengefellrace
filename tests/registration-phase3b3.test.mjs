import { confirmationRecoveryPlan } from "../registration/server/email-health.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createAzureTableRepository, createMemoryRepository } from "../registration/server/repositories.mjs";
import { createDatabase } from "../registration/server/service.mjs";
import { OrderRegistrationService, DEFAULT_MAX_RUNNERS_PER_ORDER, buildPublicStartList } from "../registration/server/order-service.mjs";
import { capacitySummary, createNextWaitingListOffer, decideRefund, issueManagementToken, requestRefund } from "../registration/server/phase3-domain.mjs";
import { createStripeGateway, executeApprovedStripeRefund } from "../registration/server/phase3-integrations.mjs";
import { createApi } from "../registration/server/api.mjs";
import { Phase3IntegrationService } from "../registration/server/phase3-service.mjs";

const start = new Date("2026-09-01T12:00:00Z");
const admin = { authenticated: true, role: "administrator", actorType: "organiser", id: "synthetic-organiser" };
const runner = (number, overrides = {}) => ({ email: `runner-${number}@example.com`, firstName: `Runner ${number}`, lastName: "Example", phone: "07700 900123", addressLine1: "1 Example Street", addressLine2: "", city: "Abergavenny", postcode: "NP7 5AA", raceCategory: number % 2 ? "Female" : "Male / Open", dateOfBirth: "1990-06-15", club: "Example Harriers", wfraMember: false, wfraMembershipNumber: "", emergencyContactName: "Contact Example", emergencyContactPhone: "07700 900456", acceptTerms: true, acceptPrivacy: true, ...overrides });
const declaration = (number) => ({ declarationIdentifier: "WFRA_SENIOR_ENTRY", declarationVersion: "21/02/23", accepted: true, typedFullName: `Runner ${number} Example`, signatoryRole: "Competitor", completedByNamedRunner: true });

function setup({ capacity = 120, memberPrice = 400, draftRetentionHours = null } = {}) {
  const state = createDatabase({ environment: "development", registrationState: "test", capacity }); state.event.capacity = capacity; state.event.wfraMemberPricePence = memberPrice;
  const sent = []; const stripeCalls = { checkout: [], refund: [] };
  const stripeGateway = {
    async createOrderCheckoutSession(input) { stripeCalls.checkout.push(input); return { id: `cs_test_order_${stripeCalls.checkout.length}`, url: `https://checkout.stripe.test/group-${stripeCalls.checkout.length}`, expiresAt: new Date(new Date(input.at).getTime() + 30 * 60_000).toISOString() }; },
    async createPartialRefund(input) { stripeCalls.refund.push(input); return { id: `re_test_${stripeCalls.refund.length}`, status: "succeeded" }; }
  };
  const emailAdapter = { kind: "test", async send(message) { sent.push(message); return { delivery: "test", externalCall: false }; } };
  const repository = createMemoryRepository(state); const orders = new OrderRegistrationService({ repository, stripeGateway, emailAdapter, publicBaseUrl: "https://development.example", draftRetentionHours });
  return { repository, orders, sent, stripeCalls, stripeGateway };
}

async function createOrder(orders, purchaserEmail = "purchaser@example.com") { const created = await orders.createOrder({ purchaserEmail }, start); assert.equal(created.ok, true); return created; }
async function add(orders, token, number, mode = "later", overrides = {}) { return orders.addRunner(token, { runner: runner(number, overrides), declarationMode: mode, declaration: mode === "now" ? declaration(number) : null }, start); }
function addWaiting(state, number, status = "waiting") {
  const entry = { id: `waiting-priority-${number}`, firstName: "Waiting", lastName: `Runner ${number}`, email: `waiting-priority-${number}@example.com`, sequence: state.waitingList.length + 1, status, joinedAt: start.toISOString() };
  state.waitingList.push(entry);
  return entry;
}
async function paidTwo() {
  const setupResult = setup(); const created = await createOrder(setupResult.orders); await add(setupResult.orders, created.orderToken, 1, "now"); await add(setupResult.orders, created.orderToken, 2, "later"); const checkout = await setupResult.orders.checkout(created.orderToken, start); assert.equal(checkout.ok, true);
  const event = { id: "evt_group_paid", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 1200, currency: "gbp", payment_status: "paid", payment_intent: "pi_test_group", metadata: { orderId: created.order.id } } } };
  assert.equal((await setupResult.orders.webhook(event, start)).ok, true); return { ...setupResult, created, checkout };
}

test("orders accept one to five runners and reject a sixth", async () => {
  const { orders } = setup(); const created = await createOrder(orders);
  for (let number = 1; number <= DEFAULT_MAX_RUNNERS_PER_ORDER; number += 1) assert.equal((await add(orders, created.orderToken, number)).ok, true);
  assert.equal((await add(orders, created.orderToken, 6)).code, "ORDER_RUNNER_LIMIT");
});

test("draft runners can be removed and recovered without reserving capacity", async () => {
  const { orders, repository } = setup(); const created = await createOrder(orders); const added = await add(orders, created.orderToken, 1, "now");
  assert.equal(capacitySummary(await repository.read()).remaining, 120);
  assert.equal((await orders.getOrder(created.orderToken)).order.runnerCount, 1);
  const removed = await orders.removeRunner(created.orderToken, added.order.registrations[0].id, start); assert.equal(removed.order.runnerCount, 0); assert.equal(capacitySummary(await repository.read()).remaining, 120);
});

test("draft runner details can be edited before payment", async () => {
  const { orders } = setup(); const created = await createOrder(orders); const added = await add(orders, created.orderToken, 1, "later"); const registrationId = added.order.registrations[0].id;
  const updated = await orders.updateRunner(created.orderToken, registrationId, { runner: runner(1, { club: "Updated Example Club" }), declarationMode: "later", declaration: null }, start);
  assert.equal(updated.ok, true); assert.equal(updated.order.registrations[0].runner.club, "Updated Example Club"); assert.equal(updated.order.registrations[0].id, registrationId);
});

test("adult emails are unique within an order and across active entries after normalisation", async () => {
  const { orders } = setup(); const first = await createOrder(orders); await add(orders, first.orderToken, 1);
  assert.equal((await add(orders, first.orderToken, 2, "later", { email: "RUNNER-1@EXAMPLE.COM" })).code, "DUPLICATE_ORDER_EMAIL");
  await orders.checkout(first.orderToken, start);
  const second = await createOrder(orders, "another-purchaser@example.com");
  assert.equal((await add(orders, second.orderToken, 3, "later", { email: "runner-1@example.com" })).code, "DUPLICATE_ACTIVE_ENTRY");
  assert.equal((await add(orders, second.orderToken, 4, "later", { email: "another-purchaser@example.com" })).ok, true);
});

test("16- and 17-year-old runners require a parent or legal guardian declaration", async () => {
  const { orders } = setup(); const created = await createOrder(orders);
  const tooYoung = await orders.addRunner(created.orderToken, { runner: runner(15, { dateOfBirth: "2010-11-29" }), declarationMode: "later", declaration: null }, start); assert.equal(tooYoung.code, "VALIDATION_ERROR"); assert.match(tooYoung.errors.dateOfBirth, /at least 16/);
  for (const [number, dateOfBirth] of [[16, "2009-11-29"], [17, "2008-11-29"]]) {
    const junior = runner(number, { dateOfBirth });
    const wrongRole = await orders.addRunner(created.orderToken, { runner: junior, declarationMode: "now", declaration: declaration(number) }, start); assert.equal(wrongRole.code, "GUARDIAN_MUST_COMPLETE_DECLARATION");
    const selfSigned = await orders.addRunner(created.orderToken, { runner: junior, declarationMode: "now", declaration: { ...declaration(number), signatoryRole: "Parent / Legal Guardian", completedByNamedRunner: false, completedByParentOrLegalGuardian: true } }, start); assert.equal(selfSigned.code, "GUARDIAN_NAME_MATCHES_RUNNER");
    const guardian = await orders.addRunner(created.orderToken, { runner: junior, declarationMode: "now", declaration: { ...declaration(number), typedFullName: `Guardian ${number} Example`, signatoryRole: "Parent / Legal Guardian", completedByNamedRunner: false, completedByParentOrLegalGuardian: true } }, start);
    assert.equal(guardian.ok, true);
  }
  const adult = await orders.addRunner(created.orderToken, { runner: runner(18, { dateOfBirth: "2007-11-29" }), declarationMode: "now", declaration: declaration(18) }, start);
  assert.equal(adult.ok, true);
});

test("declaration may be completed now only by the named runner or deferred without blocking Checkout", async () => {
  const { orders, stripeCalls, repository } = setup(); const created = await createOrder(orders);
  const forged = await orders.addRunner(created.orderToken, { runner: runner(1), declarationMode: "now", declaration: { ...declaration(1), completedByNamedRunner: false } }, start); assert.equal(forged.code, "RUNNER_MUST_COMPLETE_DECLARATION");
  assert.equal((await add(orders, created.orderToken, 1, "now")).ok, true); assert.equal((await add(orders, created.orderToken, 2, "later")).ok, true);
  const checkout = await orders.checkout(created.orderToken, start); assert.equal(checkout.ok, true); assert.equal(checkout.totalPence, 1200); assert.deepEqual(stripeCalls.checkout[0].runnerPricesPence, [600, 600]); assert.equal(capacitySummary(await repository.read()).remaining, 118);
});

test("group pricing is server authoritative and supports a configured mixed price", async () => {
  const { orders } = setup({ memberPrice: 500 }); const created = await createOrder(orders);
  await add(orders, created.orderToken, 1, "later", { wfraMember: true, wfraMembershipNumber: "SYNTHETIC-1", priceActuallyChargedPence: 1 }); await add(orders, created.orderToken, 2);
  const checkout = await orders.checkout(created.orderToken, start); assert.equal(checkout.totalPence, 1100);
});

test("agreed £6/£4 prices produce authoritative single and group totals", async () => {
  const scenarios = [
    { members: [false], total: 600 },
    { members: [true], total: 400 },
    { members: [false, false], total: 1200 },
    { members: [true, false], total: 1000 },
    { members: [true, true], total: 800 }
  ];
  for (const scenario of scenarios) {
    const current = setup(); const created = await createOrder(current.orders);
    for (const [index, member] of scenario.members.entries()) await add(current.orders, created.orderToken, index + 1, "later", member ? { wfraMember: true, wfraMembershipNumber: `WFRA-${index + 1}`, priceActuallyChargedPence: 1 } : { priceActuallyChargedPence: 1 });
    const checkout = await current.orders.checkout(created.orderToken, start); assert.equal(checkout.totalPence, scenario.total);
  }
});

test("Stripe group Checkout contains server prices and minimal non-personal metadata", async () => {
  const calls = [];
  const stripe = {
    checkout: { sessions: { async create(input, options) { calls.push({ input, options }); return { id: "cs_test_group", url: "https://checkout.stripe.test/group" }; } } },
    webhooks: { constructEvent() {} },
    refunds: { async create() {} }
  };
  const gateway = createStripeGateway({ stripe, environment: "development", secretKey: "sk_test_example_only", webhookSecret: "whsec_example_only" });
  await gateway.createOrderCheckoutSession({ orderId: "order_test", paymentId: "payment_test", checkoutAttemptId: "attempt_test", runnerPricesPence: [600, 500], successUrl: "https://development.example/success", cancelUrl: "https://development.example/cancel", at: start });
  assert.deepEqual(calls[0].input.line_items.map((item) => item.price_data.unit_amount), [600, 500]);
  assert.deepEqual(calls[0].input.metadata, { orderId: "order_test", paymentId: "payment_test", runnerCount: "2" });
  assert.match(calls[0].options.idempotencyKey, /attempt_test$/);
  assert.equal(JSON.stringify(calls[0]).includes("runner-"), false);
  assert.equal(JSON.stringify(calls[0]).includes("emergency"), false);
});

test("v4 API exposes order routes and protects organiser declaration actions", async () => {
  const calls = [];
  const orders = {
    async createOrder(body) { calls.push(["create", body]); return { ok: true, order: { id: "order_test" }, orderToken: "opaque" }; },
    async getOrder(token) { calls.push(["get", token]); return { ok: true, order: { id: "order_test" } }; },
    async recordPaperDeclaration(actor, id) { calls.push(["paper", actor, id]); return actor.authenticated ? { ok: true } : { ok: false, code: "FORBIDDEN" }; }
  };
  const phase3Integrations = { orders, async organiserTransfer(actor, id) { calls.push(["transfer", actor, id]); return actor.authenticated ? { ok: true } : { ok: false, code: "FORBIDDEN" }; } };
  const api = createApi({ service: {}, phase3Integrations, environment: "development" });
  const created = await api({ method: "POST", pathname: "/api/v4/orders", body: { purchaserEmail: "synthetic@example.com" }, hostname: "development.example" });
  assert.equal(created.status, 201);
  const current = await api({ method: "GET", pathname: "/api/v4/orders/current", headers: { "x-order-token": "opaque" }, hostname: "development.example" });
  assert.equal(current.status, 200);
  const forbidden = await api({ method: "POST", pathname: "/api/v4/organiser/registrations/reg_test/declaration/paper", hostname: "development.example" });
  assert.equal(forbidden.status, 403);
  const transferForbidden = await api({ method: "POST", pathname: "/api/v4/organiser/registrations/reg_test/transfer", hostname: "development.example", body: { runner: runner(9) } }); assert.equal(transferForbidden.status, 403);
  assert.deepEqual(calls.map((item) => item[0]), ["create", "get", "paper", "transfer"]);
});

test("capacity reservation is all-or-nothing at the boundary", async () => {
  const two = setup({ capacity: 2 }); const orderTwo = await createOrder(two.orders); await add(two.orders, orderTwo.orderToken, 1); await add(two.orders, orderTwo.orderToken, 2); assert.equal((await two.orders.checkout(orderTwo.orderToken, start)).ok, true); assert.equal(capacitySummary(await two.repository.read()).remaining, 0);
  const three = setup({ capacity: 2 }); const orderThree = await createOrder(three.orders); await add(three.orders, orderThree.orderToken, 1); await add(three.orders, orderThree.orderToken, 2); await add(three.orders, orderThree.orderToken, 3); const failed = await three.orders.checkout(orderThree.orderToken, start); assert.equal(failed.code, "GROUP_CAPACITY_UNAVAILABLE"); assert.equal(capacitySummary(await three.repository.read()).remaining, 2);
});

test("concurrent group Checkouts cannot oversubscribe capacity", async () => {
  const { orders, repository } = setup({ capacity: 3 }); const first = await createOrder(orders); const second = await createOrder(orders, "second@example.com");
  await add(orders, first.orderToken, 1); await add(orders, first.orderToken, 2); await add(orders, second.orderToken, 3); await add(orders, second.orderToken, 4);
  const outcomes = await Promise.all([orders.checkout(first.orderToken, start), orders.checkout(second.orderToken, start)]); assert.equal(outcomes.filter((item) => item.ok).length, 1); assert.equal(capacitySummary(await repository.read()).reserved, 2);
});

test("eligible waiting-list runners block new public orders while inactive history does not", async () => {
  const blocked = setup({ capacity: 2 });
  await blocked.repository.transaction((state) => ({ ok: true, waiting: addWaiting(state, 1) }));
  const blockedOrder = await blocked.orders.createOrder({ purchaserEmail: "public-runner@example.com" }, start);
  assert.equal(blockedOrder.code, "WAITING_LIST_PRIORITY");
  assert.equal((await blocked.repository.read()).orders.length, 0);

  const allowed = setup({ capacity: 2 });
  await allowed.repository.transaction((state) => {
    addWaiting(state, 1, "withdrawn");
    return { ok: true };
  });
  assert.equal((await allowed.orders.createOrder({ purchaserEmail: "public-runner@example.com" }, start)).ok, true);
});

test("an existing public draft is revalidated and blocked before Checkout when a waiting list becomes eligible", async () => {
  const current = setup({ capacity: 2 });
  const created = await createOrder(current.orders);
  await add(current.orders, created.orderToken, 1);
  await current.repository.transaction((state) => ({ ok: true, waiting: addWaiting(state, 1) }));
  const checkout = await current.orders.checkout(created.orderToken, start);
  assert.equal(checkout.code, "WAITING_LIST_PRIORITY");
  assert.equal(current.stripeCalls.checkout.length, 0);
  const state = await current.repository.read();
  assert.equal(state.registrations[0].placeStatus, "none");
  assert.equal(state.payments.length, 0);
  assert.equal(capacitySummary(state).remaining, 2);
});

test("an already reserved public Checkout remains reusable after somebody joins the waiting list", async () => {
  const current = setup({ capacity: 2 });
  const created = await createOrder(current.orders);
  await add(current.orders, created.orderToken, 1);
  const first = await current.orders.checkout(created.orderToken, start);
  await current.repository.transaction((state) => ({ ok: true, waiting: addWaiting(state, 1) }));
  const duplicate = await current.orders.checkout(created.orderToken, new Date(start.getTime() + 60_000));
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.checkoutUrl, first.checkoutUrl);
  assert.equal(current.stripeCalls.checkout.length, 1);
  assert.equal(capacitySummary(await current.repository.read()).paymentReserved, 1);
});

test("a delayed success for a released public Checkout cannot bypass waiting-list priority", async () => {
  const current = setup({ capacity: 2 });
  const created = await createOrder(current.orders);
  await add(current.orders, created.orderToken, 1, "now");
  await current.orders.checkout(created.orderToken, start);
  await current.orders.runScheduledWork(new Date(start.getTime() + 31 * 60_000));
  await current.repository.transaction((state) => ({ ok: true, waiting: addWaiting(state, 1) }));
  const reconciled = await current.orders.webhook({ id: "evt_delayed_waiting_priority", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid", payment_intent: "pi_delayed_waiting_priority" } } }, new Date(start.getTime() + 32 * 60_000));
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.manualReview, true);
  assert.equal(reconciled.confirmed, 0);
  const state = await current.repository.read();
  assert.equal(state.payments[0].status, "paid_capacity_conflict");
  assert.equal(state.payments[0].webhookReconciliationState, "manual_review");
  assert.equal(state.registrations[0].placeStatus, "none");
  assert.equal(state.emailOutbox.length, 0);
  assert.equal(state.auditEvents.at(-1).after.reason, "waiting_list_priority");
});

test("concurrent offer and public Checkout cannot consume places ahead of an eligible waiting list", async () => {
  const current = setup({ capacity: 2 });
  const created = await createOrder(current.orders);
  await add(current.orders, created.orderToken, 1);
  await current.repository.transaction((state) => {
    addWaiting(state, 1);
    addWaiting(state, 2);
    return { ok: true };
  });
  const results = await Promise.all([
    current.repository.transaction((state) => createNextWaitingListOffer(state, admin, start)),
    current.orders.checkout(created.orderToken, start)
  ]);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].code, "WAITING_LIST_PRIORITY");
  const state = await current.repository.read();
  assert.equal(capacitySummary(state).offerReserved, 1);
  assert.equal(capacitySummary(state).paymentReserved, 0);
  assert.equal(capacitySummary(state).waiting, 1);
  assert.equal(capacitySummary(state).reserved <= state.event.capacity, true);
});

test("one webhook confirms both entries exactly once while preserving declaration states", async () => {
  const { orders, repository, sent, created } = await paidTwo(); const state = await repository.read(); const registrations = state.registrations;
  assert.deepEqual(registrations.map((item) => item.placeStatus), ["confirmed", "confirmed"]); assert.deepEqual(registrations.map((item) => item.declarationStatus), ["complete", "pending"]); assert.equal(capacitySummary(state).remaining, 118);
  assert.equal(sent.filter((item) => item.template === "order_payment_confirmed").length, 1); assert.equal(sent.filter((item) => item.template === "entry_confirmed_declaration_required").length, 1);
  const replay = { id: "evt_group_paid", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 1200, currency: "gbp", payment_status: "paid", payment_intent: "pi_test_group", metadata: { orderId: created.order.id } } } }; assert.equal((await orders.webhook(replay, start)).duplicate, true);
});

test("normal single-runner payment sends one consolidated confirmation", async () => {
  const { orders, sent } = setup(); const created = await createOrder(orders); await add(orders, created.orderToken, 1, "now"); await orders.checkout(created.orderToken, start);
  await orders.webhook({ id: "evt_single_paid", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid", payment_intent: "pi_test_single" } } }, start);
  assert.deepEqual(sent.map((message) => message.template), ["entry_confirmed"]);
});

test("payment confirmation preserves the management token used to recover an unpaid order", async () => {
  const current = setup(); const created = await createOrder(current.orders); const added = await add(current.orders, created.orderToken, 1, "now");
  let recoveryToken;
  await current.repository.transaction((state) => { recoveryToken = issueManagementToken(state, added.order.registrations[0].id, { actorType: "system" }, start).token; return { ok: true }; });
  await current.orders.checkout(created.orderToken, start);
  await current.orders.webhook({ id: "evt_recovered_order_paid", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid", payment_intent: "pi_test_recovered_order" } } }, start);
  const phase3 = new Phase3IntegrationService({ repository: current.repository, stripeGateway: current.stripeGateway, emailAdapter: { kind: "test", async send() { return { delivery: "test", externalCall: false }; } }, publicBaseUrl: "https://development.example" });
  assert.equal((await phase3.paymentStatus(recoveryToken, start)).state, "paid");
  assert.equal((await current.repository.read()).managementTokens.filter((item) => !item.invalidatedAt).length, 2);
});

test("public start list is empty and excludes unpaid, reserved and waiting-list records", async () => {
  const { orders, repository } = setup();
  assert.deepEqual(buildPublicStartList(await repository.read()).entries, []);
  const created = await createOrder(orders); await add(orders, created.orderToken, 1, "later");
  assert.deepEqual(buildPublicStartList(await repository.read()).entries, []);
  await orders.checkout(created.orderToken, start);
  await repository.transaction((state) => { state.waitingList.push({ id: "waiting_test", firstName: "Waiting", lastName: "Person", email: "waiting@example.com", status: "waiting" }); return { ok: true }; });
  assert.deepEqual(buildPublicStartList(await repository.read()).entries, []);
});

test("paid group runners appear regardless of declaration state using only public fields", async () => {
  const { repository } = await paidTwo(); const state = await repository.read();
  const result = buildPublicStartList(state);
  assert.equal(result.confirmedCount, 2); assert.equal(result.capacity, 120);
  assert.deepEqual(result.entries.map((entry) => entry.runnerName), ["Runner 1 Example", "Runner 2 Example"]);
  assert.deepEqual(Object.keys(result.entries[0]).sort(), ["category", "club", "raceNumber", "runnerName"]);
  for (const forbidden of ["email", "phone", "address", "postcode", "birth", "emergency", "membership", "payment", "declaration", "token", "order", "amount", "audit"]) assert.equal(JSON.stringify(result).toLowerCase().includes(`\"${forbidden}`), false);
  assert.deepEqual(state.registrations.map((registration) => registration.declarationStatus), ["complete", "pending"]);
});

test("public start list reflects race numbers and deterministic number/name sorting", async () => {
  const { repository } = await paidTwo();
  await repository.transaction((state) => { state.registrations[1].raceNumber = 42; state.registrations[1].updatedAt = new Date("2026-09-02T12:00:00Z").toISOString(); return { ok: true }; });
  const result = buildPublicStartList(await repository.read());
  assert.deepEqual(result.entries.map((entry) => [entry.runnerName, entry.raceNumber]), [["Runner 2 Example", 42], ["Runner 1 Example", null]]);
});

test("individual refund removes only that runner from the public start list", async () => {
  const paid = await paidTwo(); const state = await paid.repository.read(); const target = state.registrations[0];
  const requested = requestRefund(state, target.id, { actorType: "runner" }, start); decideRefund(state, requested.request.id, "approved", admin, start);
  assert.equal((await executeApprovedStripeRefund(state, requested.request.id, paid.stripeGateway, admin, start)).ok, true);
  const result = buildPublicStartList(state);
  assert.deepEqual(result.entries.map((entry) => entry.runnerName), ["Runner 2 Example"]);
});

test("cancellation removes a paid runner from the public start list", async () => {
  const { repository } = await paidTwo();
  await repository.transaction((state) => { state.registrations[0].entryStatus = "cancelled"; state.registrations[0].updatedAt = new Date("2026-09-02T12:00:00Z").toISOString(); return { ok: true }; });
  assert.deepEqual(buildPublicStartList(await repository.read()).entries.map((entry) => entry.runnerName), ["Runner 2 Example"]);
});

test("transfer replaces the previous public identity without stale ownership", async () => {
  const paid = await paidTwo(); const before = await paid.repository.read(); const target = before.registrations[1];
  const phase3 = new Phase3IntegrationService({ repository: paid.repository, stripeGateway: paid.stripeGateway, emailAdapter: { kind: "test", async send(message) { paid.sent.push(message); return { delivery: "test", externalCall: false }; } }, publicBaseUrl: "https://development.example" });
  assert.equal((await phase3.organiserTransfer(admin, target.id, { runner: runner(7, { firstName: "Replacement", lastName: "Runner" }) }, start)).ok, true);
  const names = buildPublicStartList(await paid.repository.read()).entries.map((entry) => entry.runnerName);
  assert.equal(names.includes("Runner 2 Example"), false); assert.equal(names.includes("Replacement Runner"), true);
});

test("public v4 start-list route is read-only and needs no organiser authentication", async () => {
  const payload = { ok: true, confirmedCount: 1, capacity: 120, raceFull: false, lastUpdatedAt: null, entries: [{ runnerName: "Synthetic Runner", club: null, category: "Female", raceNumber: null }] };
  const api = createApi({ service: {}, phase3Integrations: { orders: { async publicStartList() { return payload; } } }, environment: "development" });
  const result = await api({ method: "GET", pathname: "/api/v4/start-list", hostname: "development.example" });
  assert.equal(result.status, 200); assert.deepEqual(result.body, payload);
});

test("future-marketing consent and subscription controls are absent", () => {
  const sources = ["registration/index.html", "registration/runner.mjs", "registration/server/order-service.mjs", "registration/server/service.mjs"].map((file) => fs.readFileSync(file, "utf8")).join("\n");
  for (const pattern of [/name=["']marketing/i, /future[-_ ](?:race|event).*consent/i, /unsubscribe/i, /marketingSubscription/i]) assert.equal(pattern.test(sources), false);
});

test("secure declaration is registration-specific, idempotent and does not change payment or capacity", async () => {
  const { orders, repository, sent } = await paidTwo(); const message = sent.find((item) => item.template === "entry_confirmed_declaration_required"); const token = new URL(message.data.secureUrl).hash.split("token=")[1];
  const before = await repository.read(); const inspected = await orders.inspectDeclaration(token); assert.equal(inspected.registration.runner.firstName, "Runner 2");
  assert.equal((await orders.completeDeclaration(token, { accepted: true, typedFullName: "Runner 2 Example", completedByNamedRunner: true }, start)).ok, true);
  assert.equal((await orders.completeDeclaration(token, { accepted: true, typedFullName: "Runner 2 Example", completedByNamedRunner: true }, start)).duplicate, true);
  const after = await repository.read(); assert.equal(after.payments[0].status, before.payments[0].status); assert.equal(capacitySummary(after).remaining, capacitySummary(before).remaining); assert.equal(after.registrations[1].declarationCompletionMethod, "digital_remote");
});

test("a deferred junior declaration records parent or legal guardian evidence", async () => {
  const current = setup(); const created = await createOrder(current.orders); await add(current.orders, created.orderToken, 1, "later", { dateOfBirth: "2009-12-01" }); await current.orders.checkout(created.orderToken, start);
  await current.orders.webhook({ id: "evt_junior_paid", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid", payment_intent: "pi_test_junior", metadata: { orderId: created.order.id } } } }, start);
  const message = current.sent.find((item) => item.template === "entry_confirmed_declaration_required"); const token = new URL(message.data.secureUrl).hash.split("token=")[1];
  const inspected = await current.orders.inspectDeclaration(token); assert.equal(inspected.registration.runner.requiresGuardianDeclaration, true);
  const rejected = await current.orders.completeDeclaration(token, { accepted: true, typedFullName: "Runner 1 Example", completedByNamedRunner: false, completedByParentOrLegalGuardian: true }, start); assert.equal(rejected.code, "GUARDIAN_NAME_MATCHES_RUNNER");
  const completed = await current.orders.completeDeclaration(token, { accepted: true, typedFullName: "Guardian Example", completedByNamedRunner: false, completedByParentOrLegalGuardian: true }, start); assert.equal(completed.ok, true);
  const state = await current.repository.read(); assert.equal(state.declarations[0].signatoryRole, "Parent / Legal Guardian"); assert.equal(state.declarations[0].typedFullName, "Guardian Example"); assert.equal(state.declarations[0].declarationVersion, "21/02/23"); assert.equal(state.declarations[0].completedAt, start.toISOString());
});

test("order, management and declaration credentials remain isolated and hashed at rest", async () => {
  const { orders, repository, sent, created } = await paidTwo(); const state = await repository.read();
  assert.equal(JSON.stringify(state).includes(created.orderToken), false);
  const runnerMessages = sent.filter((item) => ["entry_confirmed", "entry_confirmed_declaration_required"].includes(item.template)); assert.equal(runnerMessages.length, 2);
  const managementUrls = runnerMessages.map((item) => item.data.managementUrl ?? item.data.secureUrl); assert.equal(new Set(managementUrls).size, 2);
  assert.equal(runnerMessages.some((item) => JSON.stringify(item).includes(created.orderToken)), false);
  const pendingMessage = runnerMessages.find((item) => item.template === "entry_confirmed_declaration_required"); const oldToken = new URL(pendingMessage.data.secureUrl).hash.split("token=")[1];
  const pending = state.registrations.find((item) => item.declarationStatus === "pending"); await orders.resendDeclaration(admin, pending.id, start); assert.equal((await orders.inspectDeclaration(oldToken)).code, "LINK_UNAVAILABLE");
});

test("declaration recovery is non-enumerating, rate-limited and rotates the secure link", async () => {
  const { orders, sent } = await paidTwo(); const before = sent.length;
  const matching = await orders.recoverDeclarationLink("runner-2@example.com", start); const missing = await orders.recoverDeclarationLink("missing@example.com", start);
  assert.deepEqual(matching, missing); assert.equal(sent.length, before + 1);
  await orders.recoverDeclarationLink("runner-2@example.com", start); await orders.recoverDeclarationLink("runner-2@example.com", start); await orders.recoverDeclarationLink("runner-2@example.com", start);
  assert.equal(sent.filter((item) => item.template === "declaration_reminder").length, 3);
});

test("organiser can record a paper declaration with an explicit audited action", async () => {
  const { orders, repository } = await paidTwo(); const state = await repository.read(); const pending = state.registrations.find((item) => item.declarationStatus === "pending");
  assert.equal((await orders.recordPaperDeclaration({ authenticated: false }, pending.id, start)).code, "FORBIDDEN"); assert.equal((await orders.recordPaperDeclaration(admin, pending.id, start)).ok, true);
  const after = await repository.read(); assert.equal(after.registrations.find((item) => item.id === pending.id).declarationCompletionMethod, "paper_in_person"); assert.ok(after.auditEvents.find((item) => item.action === "paper_declaration_received"));
});

test("individual partial refund releases one place and cannot exceed the order payment", async () => {
  const { repository, stripeGateway, stripeCalls } = await paidTwo(); const state = await repository.read(); const target = state.registrations[0]; const requested = requestRefund(state, target.id, { actorType: "runner" }, start); decideRefund(state, requested.request.id, "approved", admin, start);
  const result = await executeApprovedStripeRefund(state, requested.request.id, stripeGateway, admin, start); assert.equal(result.ok, true); assert.equal(stripeCalls.refund[0].amountPence, 600); assert.equal(target.placeStatus, "none"); assert.equal(state.registrations[1].placeStatus, "confirmed"); assert.equal(state.payments[0].status, "paid"); assert.equal(state.orders[0].status, "partially_refunded");
  assert.equal((await executeApprovedStripeRefund(state, requested.request.id, stripeGateway, admin, start)).code, "REFUND_NOT_READY");
});

test("Stripe refund and notification side effects are not repeated by Azure ETag retries", async () => {
  const paid = await paidTwo(); let stored = await paid.repository.read(); const target = stored.registrations[1];
  const requested = requestRefund(stored, target.id, { actorType: "runner" }, start); decideRefund(stored, requested.request.id, "approved", admin, start);
  let writes = 0; let etag = 1;
  const repository = createAzureTableRepository({
    async loadPartition() { return { state: structuredClone(stored), etag: String(etag) }; },
    async submitTransaction({ after }) {
      writes += 1;
      if (writes % 2 === 1) { const error = new Error("synthetic conflict"); error.statusCode = 412; throw error; }
      stored = structuredClone(after); etag += 1;
    }
  });
  const delivered = [];
  const phase3 = new Phase3IntegrationService({ repository, stripeGateway: paid.stripeGateway, emailAdapter: { kind: "test", async send(message) { delivered.push(message); return { delivery: "test", externalCall: false }; } }, publicBaseUrl: "https://development.example" });
  const result = await phase3.refund(admin, requested.request.id, start); const final = await repository.read();
  assert.equal(result.ok, true); assert.equal(paid.stripeCalls.refund.length, 1); assert.equal(delivered.filter((item) => item.template === "refund_completed").length, 1);
  assert.equal(final.registrations.find((item) => item.id === target.id).placeStatus, "none"); assert.equal(final.payments[0].refundedAmountPence, 600); assert.equal(capacitySummary(final).remaining, 119);
  assert.equal(final.communications.filter((item) => item.template === "refund_completed").length, 1); assert.equal(writes, 6);
});

test("Stripe webhook converges after storage failure without duplicate payment, place or provider communication", async () => {
  const prepared = setup(); const created = await createOrder(prepared.orders); await add(prepared.orders, created.orderToken, 1, "later"); await prepared.orders.checkout(created.orderToken, start);
  let stored = await prepared.repository.read(); let etag = 1; let writes = 0; let sendCalls = 0;
  const providerEffects = new Set();
  const repository = createAzureTableRepository({
    async loadPartition() { return { state: structuredClone(stored), etag: String(etag) }; },
    async submitTransaction({ after }) {
      writes += 1;
      if (writes === 1) { const error = new Error("synthetic storage outage"); error.statusCode = 503; throw error; }
      stored = structuredClone(after); etag += 1;
    },
    retryDelay: async () => {}
  });
  const emailAdapter = { kind: "test", async send(message) { sendCalls += 1; providerEffects.add(message.deliveryIdempotencyKey); return { delivery: "test", externalCall: true, providerReference: `deduplicated-${message.deliveryIdempotencyKey}` }; } };
  const orders = new OrderRegistrationService({ repository, stripeGateway: prepared.stripeGateway, emailAdapter, publicBaseUrl: "https://development.example" });
  const event = { id: "evt_storage_retry", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid", payment_intent: "pi_storage_retry", metadata: { orderId: created.order.id } } } };
  await assert.rejects(orders.webhook(event, start), /synthetic storage outage/);
  assert.equal(stored.payments[0].status, "checkout_pending");
  assert.equal((await orders.webhook(event, start)).ok, true);
  const final = await repository.read();
  assert.equal(final.payments.length, 1); assert.equal(final.payments[0].status, "paid");
  assert.equal(final.registrations.filter((item) => item.placeStatus === "confirmed").length, 1);
  assert.equal(final.processedPaymentEvents.filter((item) => item.id === event.id).length, 1);
  assert.equal(final.communications.filter((item) => item.template === "entry_confirmed_declaration_required").length, 1);
  assert.equal(providerEffects.size, 1); assert.equal(sendCalls, 1);
});

test("email provider failure cannot roll back authoritative paid state and resend remains independent", async () => {
  const prepared = setup(); const created = await createOrder(prepared.orders); const added = await add(prepared.orders, created.orderToken, 1, "later"); await prepared.orders.checkout(created.orderToken, start);
  let providerAvailable = false; const sent = [];
  const emailAdapter = { kind: "test", async send(message) { if (!providerAvailable) throw new Error("synthetic email outage"); sent.push(message); return { delivery: "test", externalCall: true, providerReference: "synthetic-email-retry" }; } };
  const orders = new OrderRegistrationService({ repository: prepared.repository, stripeGateway: prepared.stripeGateway, emailAdapter, publicBaseUrl: "https://development.example" });
  const event = { id: "evt_email_failure", type: "checkout.session.completed", data: { object: { id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid", payment_intent: "pi_email_failure", metadata: { orderId: created.order.id } } } };
  assert.equal((await orders.webhook(event, start)).ok, true);
  const paid = await prepared.repository.read();
  assert.equal(paid.payments[0].status, "paid"); assert.equal(paid.registrations[0].placeStatus, "confirmed");
  assert.equal(paid.communications.filter((item) => item.delivery === "failed").length, 1);
  providerAvailable = true;
  assert.equal((await orders.resendDeclaration(admin, added.order.registrations[0].id, start)).ok, true);
  assert.equal(sent.length, 1);
  const final = await prepared.repository.read();
  assert.equal(final.payments[0].status, "paid"); assert.equal(final.registrations[0].placeStatus, "confirmed");
  assert.ok(final.communications.some((item) => item.template === "declaration_reminder" && item.delivery === "test"));
});

test("Checkout expiry releases every runner and scheduler reminders stop after completion", async () => {
  const { orders, repository, sent } = setup(); const created = await createOrder(orders); const added = await add(orders, created.orderToken, 1); await orders.checkout(created.orderToken, start);
  const expired = await orders.runScheduledWork(new Date("2026-09-01T12:31:00Z")); assert.equal(expired.abandonedOrders, 1); assert.equal(capacitySummary(await repository.read()).remaining, 120);
  assert.equal(sent.some((message) => message.template === "payment_session_expired"), false);
  const registrationId = added.order.registrations[0].id;
  assert.equal((await orders.updateRunner(created.orderToken, registrationId, { runner: runner(1, { club: "Edited after expiry" }), declarationMode: "later" }, new Date("2026-09-01T12:32:00Z"))).ok, true);
  assert.equal((await orders.removeRunner(created.orderToken, registrationId, new Date("2026-09-01T12:33:00Z"))).ok, true);
  const paid = await paidTwo(); const weekLater = await paid.orders.runScheduledWork(new Date("2026-09-08T12:01:00Z")); assert.equal(weekLater.declarationReminders, 1); assert.equal(paid.sent.filter((item) => item.template === "declaration_reminder").length, 1);
  assert.equal((await paid.orders.runScheduledWork(new Date("2026-11-26T12:00:00Z"))).declarationReminders, 0);
  const reminder = paid.sent.find((item) => item.template === "declaration_reminder"); const declarationToken = new URL(reminder.data.secureUrl).hash.split("token=")[1]; await paid.orders.completeDeclaration(declarationToken, { accepted: true, typedFullName: "Runner 2 Example", completedByNamedRunner: true }, new Date("2026-09-08T12:02:00Z"));
  assert.equal((await paid.orders.runScheduledWork(new Date("2026-11-26T12:00:00Z"))).declarationReminders, 0);
});

test("draft cleanup is available only with an explicitly configured retention period", async () => {
  const disabled = setup(); const first = await createOrder(disabled.orders); await add(disabled.orders, first.orderToken, 1); assert.equal((await disabled.orders.runScheduledWork(new Date("2026-09-03T12:00:00Z"))).abandonedOrders, 0);
  const enabled = setup({ draftRetentionHours: 24 }); const second = await createOrder(enabled.orders); await add(enabled.orders, second.orderToken, 2); assert.equal((await enabled.orders.runScheduledWork(new Date("2026-09-03T12:00:00Z"))).abandonedOrders, 1); assert.equal((await enabled.orders.getOrder(second.orderToken)).code, "ORDER_TOKEN_INVALID");
});

test("secure order recovery reuses a valid Checkout and safely replaces an expired one", async () => {
  const { orders, repository, stripeCalls } = setup({ capacity: 4 }); const created = await createOrder(orders); await add(orders, created.orderToken, 1); await add(orders, created.orderToken, 2);
  const first = await orders.checkout(created.orderToken, start); assert.equal(first.ok, true); assert.equal(capacitySummary(await repository.read()).remaining, 2);
  const freshBrowser = await orders.getOrder(created.orderToken); assert.equal(freshBrowser.order.paymentRequired, true); assert.equal(freshBrowser.order.canContinuePayment, true);
  const resumed = await orders.checkout(created.orderToken, new Date("2026-09-01T12:10:00Z")); assert.equal(resumed.duplicate, true); assert.equal(resumed.checkoutUrl, first.checkoutUrl); assert.equal(stripeCalls.checkout.length, 1);
  const replacement = await orders.checkout(created.orderToken, new Date("2026-09-01T12:31:00Z")); assert.equal(replacement.ok, true); assert.notEqual(replacement.checkoutUrl, first.checkoutUrl); assert.equal(stripeCalls.checkout.length, 2);
  const state = await repository.read(); assert.equal(state.payments.length, 1); assert.deepEqual(state.payments[0].checkoutAttempts.map((attempt) => attempt.status), ["expired", "active"]); assert.equal(capacitySummary(state).remaining, 2);
  assert.notEqual(stripeCalls.checkout[0].checkoutAttemptId, stripeCalls.checkout[1].checkoutAttemptId);
});

test("expired order retry recalculates price and revalidates all-or-nothing capacity", async () => {
  const setupResult = setup({ capacity: 3 }); const created = await createOrder(setupResult.orders); await add(setupResult.orders, created.orderToken, 1); await add(setupResult.orders, created.orderToken, 2); await setupResult.orders.checkout(created.orderToken, start);
  await setupResult.repository.transaction((state) => { state.event.capacity = 1; return { ok: true }; });
  const rejected = await setupResult.orders.checkout(created.orderToken, new Date("2026-09-01T12:31:00Z")); assert.equal(rejected.code, "GROUP_CAPACITY_UNAVAILABLE"); assert.equal(rejected.availablePlaces, 1); assert.equal(setupResult.stripeCalls.checkout.length, 1); assert.equal(capacitySummary(await setupResult.repository.read()).reserved, 0);
});

test("organiser transfer preserves payment/place, revokes old links and resets declaration", async () => {
  const paid = await paidTwo(); const before = await paid.repository.read(); const target = before.registrations[1]; const oldRunnerId = target.runnerId; const paymentId = before.payments[0].id;
  const priorMessage = paid.sent.find((item) => item.template === "entry_confirmed_declaration_required"); const oldManagementToken = new URL(priorMessage.data.managementUrl).hash.split("token=")[1]; const oldDeclarationToken = new URL(priorMessage.data.secureUrl).hash.split("token=")[1];
  const phase3 = new Phase3IntegrationService({ repository: paid.repository, stripeGateway: paid.stripeGateway, emailAdapter: { kind: "test", async send(message) { paid.sent.push(message); return { delivery: "test", externalCall: false }; } }, publicBaseUrl: "https://development.example" });
  const amended = await phase3.amend(oldManagementToken, { phone: "07700 900999", club: "Corrected Club" }, start); assert.equal(amended.ok, true); assert.equal((await paid.repository.read()).registrations[1].runnerId, oldRunnerId);
  const transferred = await phase3.organiserTransfer(admin, target.id, { runner: runner(3) }, start); assert.equal(transferred.ok, true); assert.equal("replacementManagementToken" in transferred, false);
  assert.equal((await phase3.managementEntry(oldManagementToken, start)).code, "MANAGEMENT_TOKEN_EXPIRED"); assert.equal((await paid.orders.inspectDeclaration(oldDeclarationToken)).code, "LINK_UNAVAILABLE");
  const after = await paid.repository.read(); const registration = after.registrations.find((item) => item.id === target.id);
  assert.notEqual(registration.runnerId, oldRunnerId); assert.equal(registration.placeStatus, "confirmed"); assert.equal(registration.declarationStatus, "pending"); assert.equal(after.payments[0].id, paymentId); assert.equal(after.payments[0].status, "paid");
  assert.ok(after.auditEvents.find((item) => item.action === "runner_details_amended")); assert.ok(after.auditEvents.find((item) => item.action === "organiser_entry_transferred" && item.after.cutoffOverride === false));
  const transferMessages = paid.sent.filter((item) => ["entry_transferred_previous_runner", "entry_transferred"].includes(item.template)); assert.equal(transferMessages.length, 2);
  const newDeclaration = [...paid.sent].reverse().find((item) => item.template === "entry_transferred" && item.registrationId === target.id); const newDeclarationToken = new URL(newDeclaration.data.secureUrl).hash.split("token=")[1];
  assert.equal((await paid.orders.completeDeclaration(newDeclarationToken, { accepted: true, typedFullName: "Runner 3 Example", completedByNamedRunner: true }, start)).ok, true);
  const complete = await paid.repository.read(); assert.equal(complete.registrations.find((item) => item.id === target.id).declarationStatus, "complete"); assert.equal(complete.payments[0].status, "paid");
});

test("organiser transfer after cutoff requires an explicit audited override", async () => {
  const paid = await paidTwo(); const state = await paid.repository.read(); const target = state.registrations[0];
  const phase3 = new Phase3IntegrationService({ repository: paid.repository, stripeGateway: paid.stripeGateway, emailAdapter: { kind: "test", async send(message) { paid.sent.push(message); return { delivery: "test", externalCall: false }; } }, publicBaseUrl: "https://development.example" });
  const afterCutoff = new Date("2026-12-01T12:00:00Z"); assert.equal((await phase3.organiserTransfer(admin, target.id, { runner: runner(4) }, afterCutoff)).code, "ORGANISER_OVERRIDE_REQUIRED");
  assert.equal((await phase3.organiserTransfer(admin, target.id, { runner: runner(4), overrideCutoff: true }, afterCutoff)).ok, true);
  const final = await paid.repository.read(); assert.ok(final.auditEvents.find((item) => item.action === "organiser_entry_transferred" && item.after.cutoffOverride === true));
});

test("inactive states block ordinary Checkout before issuing or returning a session", async () => {
  for (const mode of ["PAUSED", "CLOSED", "CLOSED_FINAL"]) {
    for (const status of ["draft", "checkout_expired", "checkout_pending"]) {
      const { repository, orders, stripeCalls } = setup();
      const { orderToken } = await createOrder(orders);
      await add(orders, orderToken, 1, "now");
      if (status === "checkout_pending") assert.ok((await orders.checkout(orderToken, start)).ok);
      await repository.transaction(state => {
        state.registrationState = mode;
        state.orders[0].status = status;
        return { ok: true };
      });
      const prior = await repository.read();
      const calls = stripeCalls.checkout.length;
      assert.equal((await orders.checkout(orderToken, start)).code, "REGISTRATION_NOT_ACCEPTING");
      assert.equal(stripeCalls.checkout.length, calls);
      assert.deepEqual(await repository.read(), prior);
    }
  }
});

test("paused orders still reconcile a late payment and approved refund", async () => {
  const { orders, repository, stripeGateway } = setup();
  const created = await createOrder(orders);
  await add(orders, created.orderToken, 1, "now");
  await orders.checkout(created.orderToken, start);
  await repository.transaction(state => { state.registrationState = "PAUSED"; return { ok: true }; });
  const event = { id: "evt_late", type: "checkout.session.completed", data: { object: {
    id: "cs_test_order_1", amount_total: 600, currency: "gbp", payment_status: "paid",
    payment_intent: "pi_test_late", metadata: { orderId: created.order.id }
  } } };
  assert.ok((await orders.webhook(event, start)).ok);
  const state = await repository.read();
  assert.equal(state.payments[0].status, "paid");
  const { request } = requestRefund(state, state.registrations[0].id, { actorType: "runner" }, start);
  decideRefund(state, request.id, "approved", admin, start);
  assert.ok((await executeApprovedStripeRefund(state, request.id, stripeGateway, admin, start)).ok);
});

test("scheduled declarations and recovery stop at race start", async () => {
  const { orders, repository, sent } = await paidTwo();
  const at = new Date((await repository.read()).event.raceStartUtc);
  const count = sent.length;
  const service = new Phase3IntegrationService({ repository });
  assert.equal((await orders.runScheduledWork(at)).declarationReminders, 0);
  assert.equal((await service.runScheduledConfirmationRecovery(admin, {}, at)).status, "after_race");
  assert.equal(sent.length, count);
});

async function pausedGroup() {
  const fixture = setup();
  const { orders, repository } = fixture;
  const { orderToken, order } = await createOrder(orders);
  await add(orders, orderToken, 1, "now");
  await add(orders, orderToken, 2, "later");
  assert.ok((await orders.checkout(orderToken, start)).ok);
  await repository.transaction(state => { state.registrationState = "PAUSED"; return { ok: true }; });
  const event = { id: "evt_group", type: "checkout.session.completed", data: { object: {
    id: "cs_test_order_1", payment_status: "paid", amount_total: 1200, currency: "gbp",
    payment_intent: "pi_group", metadata: { orderId: order.id }
  } } };
  return { ...fixture, event, boundary: new Date((await repository.read()).event.raceStartUtc) };
}

test("paused group settles at race start without declaration, management, entry or purchaser mail", async () => {
  const { repository, orders, sent, event, boundary } = await pausedGroup();
  const initial = await repository.read();
  const pending = structuredClone(event);
  pending.id = "evt_unpaid"; pending.data.object.payment_status = "unpaid";
  assert.equal((await orders.webhook(pending, start)).paymentStatus, "processing");
  event.type = "checkout.session.async_payment_succeeded";
  assert.equal((await orders.webhook(event, boundary)).confirmed, 2);
  assert.ok((await orders.webhook(event, boundary)).duplicate);
  for (const type of ["checkout.session.expired", "checkout.session.async_payment_failed"]) {
    await orders.webhook({ ...event, id: type, type }, boundary);
  }
  const state = await repository.read();
  assert.equal(state.registrationState, "PAUSED");
  assert.equal(state.payments[0].status, "paid");
  assert.ok(state.registrations.every(r => r.placeStatus === "confirmed"));
  assert.deepEqual(confirmationRecoveryPlan(state), []);
  assert.deepEqual(state.auditEvents.slice(0, initial.auditEvents.length), initial.auditEvents);
  assert.deepEqual(state.managementTokens, initial.managementTokens);
  assert.deepEqual(state.declarationTokens, initial.declarationTokens);
  assert.equal(state.emailOutbox.length, 0);
  assert.deepEqual(sent, []);
});

test("delayed valid payment after release or a post-start checkout goes to review without admission", async () => {
  for (const kind of ["released", "new", "missing"]) {
    const { orders, repository, sent, event, boundary } = await pausedGroup();
    if (kind === "released") await orders.webhook({ ...event, id: "expiry", type: "checkout.session.expired" }, start);
    else await repository.transaction(state => {
      state.payments[0].checkoutAttempts[0].createdAt = kind === "new" ? boundary.toISOString() : null;
      return { ok: true };
    });
    const result = await orders.webhook(event, new Date(boundary.getTime() + 86400000));
    assert.ok(result.manualReview);
    assert.equal(result.confirmed, 0);
    await orders.webhook({ ...event, id: "second_success" }, boundary);
    const state = await repository.read();
    assert.equal(state.payments[0].actualPaidAmountPence, 1200);
    assert.equal(state.payments[0].webhookReconciliationState, "manual_review");
    assert.ok(state.registrations.every(r => r.placeStatus !== "confirmed"));
    assert.deepEqual(sent, []);
  }
});

test("unknown, inconsistent and unconfirmed payment evidence cannot settle a paused order", async () => {
  const { orders, repository, sent, event, boundary } = await pausedGroup();
  for (const patch of [{ id: "unknown" }, { amount_total: 1 }, { currency: "usd" },
    { payment_status: undefined }, { payment_intent: null }, { metadata: { orderId: "wrong" } }]) {
    const bad = structuredClone(event);
    Object.assign(bad.data.object, patch);
    assert.equal((await orders.webhook(bad, boundary)).ok, false);
  }
  assert.equal((await repository.read()).payments[0].status, "checkout_pending");
  assert.deepEqual(sent, []);
});

test("pre-race failed delivery is not retried by duplicate event or recovery after the start", async () => {
  const { orders, repository, event, boundary } = await pausedGroup();
  let calls = 0;
  orders.emailAdapter = { async send() { calls++; throw Error("synthetic"); } };
  assert.equal((await orders.webhook(event, start)).emailFailures, 3);
  assert.equal(calls, 3);
  assert.ok((await orders.webhook(event, boundary)).duplicate);
  assert.equal((await orders.recoverOneConfirmation(admin, {}, boundary)).code, "AFTER_RACE");
  const state = await repository.read();
  const id = state.registrations[1].id;
  assert.equal((await orders.resendDeclaration(admin, id, boundary)).code, "AFTER_RACE");
  await orders.recoverDeclarationLink(runner(2).email, boundary);
  const service = new Phase3IntegrationService({ repository, emailAdapter: orders.emailAdapter });
  await service.recoverManagementLink(runner(2).email, boundary);
  assert.equal((await service.resendManagementLink(admin, id, boundary)).code, "AFTER_RACE");
  assert.equal((await service.offerNextWaitingPlace(admin, boundary)).code, "AFTER_RACE");
  assert.equal((await service.retryWaitingPlaceOfferEmail(admin, "waiting", boundary)).code, "AFTER_RACE");
  assert.equal(calls, 3);
  assert.deepEqual((await repository.read()).emailOutbox, state.emailOutbox);
});

test("post-race approved partial refund uses only the fake provider and cannot be undone by expiry", async () => {
  const { orders, event, repository, stripeGateway, stripeCalls, boundary, sent } = await pausedGroup();
  await orders.webhook(event, start);
  const before = sent.length;
  const id = await repository.transaction(state => {
    const { request } = requestRefund(state, state.registrations[0].id, { actorType: "runner" }, start);
    decideRefund(state, request.id, "approved", admin, start);
    return request.id;
  });
  const service = new Phase3IntegrationService({ repository, stripeGateway, emailAdapter: orders.emailAdapter });
  assert.ok((await service.refund(admin, id, boundary)).ok);
  assert.equal(stripeCalls.refund.length, 1);
  assert.deepEqual(sent.slice(before).map(message => message.template), ["refund_completed"]);
  await orders.webhook({ ...event, id: "later_expiry", type: "checkout.session.expired" }, boundary);
  const state = await repository.read();
  assert.equal(state.refundRequests[0].status, "refunded");
  assert.equal(state.payments[0].refundedAmountPence, 600);
  assert.equal(state.registrations[1].placeStatus, "confirmed");
});

test("verified webhook without order metadata resolves the recorded session, never an unknown session", async () => {
  const { event, repository, boundary, orders, sent } = await pausedGroup();
  delete event.data.object.metadata;
  const service = new Phase3IntegrationService({ repository, emailAdapter: orders.emailAdapter,
    stripeGateway: { verifyWebhook: () => event } });
  assert.equal((await service.webhook("fixture", "fixture", boundary)).confirmed, 2);
  event.id = "unknown_session";
  event.data.object.id = "wrong_session";
  assert.equal((await service.webhook("fixture", "fixture", boundary)).code, "PAYMENT_MISMATCH");
  assert.deepEqual(sent, []);
});
