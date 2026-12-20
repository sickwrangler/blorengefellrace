import { prototype, canTest, supportsManagedApi } from "./prototype-client.mjs";
import { queryRegistrations } from "./preview-repository.mjs";
import { runnerMessageForCode } from "./runner-errors.mjs";
import { availableOrganiserActions } from "./organiser-view.mjs";

let currentState;
let currentRemainingPlaces = 0;
let selectedReference = new URLSearchParams(window.location.search).get("ref");
let markingViewed = false;
let pendingCancellation = null;
let pendingTransfer = null;
let pendingRaceNumber = null;
let pendingCorrection = null;
let pendingWaitingListAction = null;
let pendingOrganiserWithdrawal = null;
let restoreSource = null;
let currentIntegrations = { paymentsAvailable: false, email: "captured-only" };
if (canTest) await render().catch(() => showNotice("Registration data is unavailable. Reload the dashboard to try again.", true));

function showNotice(message, error = false) {
  const notice = document.querySelector("#organiser-alert"); notice.textContent = message; notice.hidden = false;
  notice.classList.toggle("form-alert--success", !error); notice.focus();
}
function operationReference(result) {
  return result.requestId ? ` Request ID ${result.requestId}.` : "";
}

function setOperationFeedback(element, message, tone) {
  element.textContent = message;
  element.dataset.tone = tone;
  element.hidden = false;
}

function showOperationNotice(message, tone) {
  const notice = document.querySelector("#operation-notice");
  setOperationFeedback(notice.querySelector("[role=status]"), message, tone);
  notice.dataset.tone = tone;
  notice.hidden = false;
  notice.querySelector("[role=status]").focus({ preventScroll: true });
}

function uncertainOperation(result) {
  return result.ok || ["OPERATION_OUTCOME_UNKNOWN", "TRANSFER_OUTCOME_UNKNOWN", "API_UNAVAILABLE", "PRODUCTION_STATE_UNAVAILABLE", "MANAGEMENT_UNAVAILABLE", "REGISTRATION_WRITE_CONFLICT", "TRANSFER_ENTRY_CHANGED", "WITHDRAWAL_ENTRY_MISMATCH"].includes(result.code);
}

function committedOperation(result, matches) {
  return result.ok === true && result.committed === true && Boolean(result.registration && matches(result.registration));
}

function notificationNeedsReview(result) {
  return result.notificationDeliveryFailed || [result.notificationDelivery, result.replacementNotification]
    .some((status) => status && !["queued", "sent"].includes(status));
}

async function runOrganiserOperation(form, feedback, send) {
  const submit = form.querySelector('button[type="submit"]');
  const close = form.querySelector('button[type="button"]');
  const dialog = form.closest("dialog");
  const label = submit.textContent;
  submit.disabled = close.disabled = true;
  submit.textContent = "Processing…";
  setOperationFeedback(feedback, "Processing…", "processing");
  const preventClose = (event) => event.preventDefault();
  dialog.addEventListener("cancel", preventClose);
  try {
    return await send();
  } catch {
    return { ok: false, code: "OPERATION_OUTCOME_UNKNOWN" };
  } finally {
    submit.textContent = label;
    close.disabled = false;
    dialog.removeEventListener("cancel", preventClose);
  }
}

async function reconcileOrganiserOperation(id, matches, result, feedback, dialog, successMessage) {
  setOperationFeedback(feedback, "Checking the current entry…", "processing");
  let message = "The change is not visible in the refreshed entry. The original request may still be running. Recheck the entry before taking further action.";
  if (["REGISTRATION_WRITE_CONFLICT", "TRANSFER_ENTRY_CHANGED", "WITHDRAWAL_ENTRY_MISMATCH"].includes(result.code)) {
    message = runnerMessageForCode(result.code);
  }
  try {
    const snapshot = await prototype.all({ signal: AbortSignal.timeout(10_000) });
    if (!snapshot.state) throw new Error("Snapshot unavailable");
    const current = snapshot.state.registrations.find((entry) => entry.id === id);
    if (current && matches(current)) {
      dialog.close();
      showOperationNotice(successMessage + operationReference(result), "warning");
      await render().catch(() => {});
      return;
    }
  } catch {
    message = "The outcome and current entry could not be verified. Refresh places before taking further action.";
  }
  setOperationFeedback(feedback, message + operationReference(result), "warning");
  feedback.focus();
}

async function render() {
  const [snapshot, integrations] = await Promise.all([prototype.all(), prototype.integrationStatus()]);
  if (!snapshot.state) throw new Error("Registration data unavailable");
  currentState = snapshot.state; currentIntegrations = integrations;
  const reviews = currentState.paymentReviews ?? [];
  let reviewNotice = document.querySelector("#payment-review-notice");
  if (!reviewNotice) {
    reviewNotice = document.createElement("p"); reviewNotice.id = "payment-review-notice";
    reviewNotice.className = "form-alert"; reviewNotice.setAttribute("role", "status");
    document.querySelector("#organiser-alert").insertAdjacentElement("afterend", reviewNotice);
  }
  reviewNotice.hidden = reviews.length === 0;
  reviewNotice.textContent = `${reviews.length} payment reservation${reviews.length === 1 ? "" : "s"} need organiser review; ${reviews.filter((review) => review.overdue).length} overdue. Places remain held. Open each entry and use Check Stripe payment; review unresolved results within two hours.`;
  const active = currentState.registrations.filter((item) => !["cancelled", "place_released", "withdrawn"].includes(item.entryStatus));
  const accepted = active.filter((item) => item.placeStatus === "confirmed").length;
  const reserved = active.filter((item) => item.placeStatus === "payment_reserved").length;
  const waiting = active.filter((item) => item.entryStatus === "waiting_list").length;
  const attention = active.filter((item) => (["created", "not_configured", "declined", "abandoned", "failed", "expired"].includes(item.paymentStatus) || item.payment?.reservationReview?.status === "open")).length;
  const declarations = active.filter((item) => item.placeStatus === "confirmed" && item.declarationStatus === "pending").length;
  document.querySelector("#summary-accepted").textContent = accepted;
  document.querySelector("#summary-payment-reservations").textContent = reserved;
  const waitingCount = currentState.waitingListSummary?.currentlyWaiting ?? snapshot.totals?.waiting ?? waiting;
  document.querySelector("#summary-offer-reservations").textContent = currentState.waitingListSummary?.outstandingOffers ?? 0;
  const remainingPlaces = snapshot.totals?.remaining ?? Math.max(0, currentState.event.capacity - accepted - reserved);
  currentRemainingPlaces = remainingPlaces;
  document.querySelector("#summary-waiting").textContent = waitingCount;
  document.querySelector("#summary-payments").textContent = attention;
  document.querySelector("#summary-declarations").textContent = declarations;
  document.querySelector("#summary-remaining").textContent = remainingPlaces;
  const offerButton = document.querySelector("#offer-next-waiting-place");
  offerButton.disabled = waitingCount < 1 || remainingPlaces < 1;
  document.querySelector("#waiting-list-operations-note").textContent = waitingCount < 1 ? "Nobody is currently waiting." : remainingPlaces < 1 ? `${waitingCount} ${waitingCount === 1 ? "person is" : "people are"} waiting; an offer can be sent after a place is released.` : `${waitingCount} ${waitingCount === 1 ? "person is" : "people are"} waiting and ${remainingPlaces} ${remainingPlaces === 1 ? "place is" : "places are"} available.`;
  const environment = currentState.environment === "production" ? "Production" : "Development";
  const currentOperationalState = currentState.phase3RegistrationState ?? "CLOSED";
  const stateLabel = currentOperationalState === "PRIVATE_LIVE" ? "Private" : currentOperationalState === "CLOSED_FINAL" ? "Closed" : `${currentOperationalState[0]}${currentOperationalState.slice(1).toLowerCase()}`;
  const stripeLabel = integrations.stripe === "live" ? "Stripe live" : integrations.paymentsAvailable ? "Stripe sandbox" : "Payments unavailable";
  document.querySelector("#environment-status").textContent = `${environment} · ${stateLabel} · ${stripeLabel}`;
  document.querySelector("#integration-status").textContent = `${stripeLabel} · ${integrations.externalEmailAvailable ? "Controlled email" : "Email captured only"}`;
  document.querySelector("#provider-proof-option").hidden = !(currentState.environment === "production" && currentOperationalState === "CLOSED" && integrations.stripe === "live" && integrations.externalEmailAvailable !== true && currentState.event.under18EntriesEnabled === false);
  document.querySelector("#technical-environment").textContent = snapshot.diagnostics.environment;
  document.querySelector("#technical-storage").textContent = snapshot.diagnostics.storageType;
  document.querySelector("#technical-schema").textContent = snapshot.diagnostics.schemaVersion;
  if (snapshot.recovery) showNotice(snapshot.recovery.message, true);
  renderWaitingList(); renderList(); renderProgress(); await Promise.all([renderPrivateInvitations(), renderEmailHealth()]);
  const selected = currentState.registrations.find((item) => item.testReference === selectedReference);
  if (selected) {
    renderDetail(selected);
    await renderAudit(selected);
    if (!currentState.testProgress.organiserViewed && !markingViewed) {
      markingViewed = true; await prototype.markViewed(selectedReference); markingViewed = false;
      currentState.testProgress.organiserViewed = true; renderProgress();
    }
  } else {
    document.querySelector("#entry-detail").hidden = true;
    if (selectedReference) { selectedReference = null; history.replaceState(null, "", "dashboard.html"); }
  }
}
function waitingListStatus(item) {
  if (item.offerStatus === "offered") return item.offerEmailDelivery === "failed"
    ? { label: "Offer reserved · email failed", className: "status-badge--warning" }
    : item.offerEmailDelivery === "pending"
      ? { label: "Offer reserved · email pending", className: "status-badge--info" }
      : { label: "Offer sent", className: "status-badge--info" };
  const labels = { waiting: "Waiting", accepted: "Offer accepted", declined: "Declined", expired: "Expired", withdrawn: "Withdrawn", offered: "Offer sent" };
  const classNames = { waiting: "status-badge--positive", accepted: "status-badge--positive", declined: "status-badge--neutral", expired: "status-badge--neutral", withdrawn: "status-badge--neutral", offered: "status-badge--info" };
  return { label: labels[item.status] ?? String(item.status || "Unknown").replaceAll("_", " "), className: classNames[item.status] ?? "status-badge--neutral" };
}
function formatWaitingTime(value, dateOnly = false) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "—";
  return dateOnly ? date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
function filteredWaitingList() {
  const search = document.querySelector("#waiting-list-search").value.trim().toLowerCase();
  const filter = document.querySelector("#waiting-list-filter").value;
  return (currentState.waitingList ?? []).filter((item) => {
    const matchesSearch = !search || [item.firstName, item.lastName, item.email].some((value) => String(value ?? "").toLowerCase().includes(search));
    const matchesFilter = !filter || (filter === "offered" ? item.offerStatus === "offered" : item.status === filter);
    return matchesSearch && matchesFilter;
  });
}
function renderWaitingList() {
  const summary = currentState.waitingListSummary ?? { currentlyWaiting: 0, outstandingOffers: 0, accepted: 0, declined: 0, expired: 0, failedOfferEmails: 0 };
  document.querySelector("#waiting-summary-waiting").textContent = summary.currentlyWaiting;
  document.querySelector("#waiting-summary-offered").textContent = summary.outstandingOffers;
  document.querySelector("#waiting-summary-accepted").textContent = summary.accepted;
  document.querySelector("#waiting-summary-declined").textContent = summary.declined;
  document.querySelector("#waiting-summary-expired").textContent = summary.expired;
  document.querySelector("#waiting-summary-email-failed").textContent = summary.failedOfferEmails ?? 0;
  const rows = document.querySelector("#waiting-list-rows"); rows.replaceChildren();
  const items = filteredWaitingList();
  for (const item of items) {
    const row = document.createElement("tr");
    if (item.status !== "waiting" && item.offerStatus !== "offered") row.classList.add("waiting-list-row--historical");
    const position = document.createElement("td"); position.textContent = item.currentPosition ?? "—";
    const name = document.createElement("td"); name.textContent = `${item.firstName} ${item.lastName}`.trim();
    const email = document.createElement("td"); email.textContent = item.email;
    const status = document.createElement("td"); const badge = document.createElement("span"); const statusView = waitingListStatus(item); badge.className = `status-badge ${statusView.className}`; badge.textContent = statusView.label; status.append(badge);
    const joined = document.createElement("td"); joined.textContent = formatWaitingTime(item.joinedAt, true);
    const offer = document.createElement("td");
    const offerParts = [];
    if (item.offerCreatedAt) offerParts.push(`Sent ${formatWaitingTime(item.offerCreatedAt)}`);
    if (item.offerExpiresAt) offerParts.push(`${item.offerStatus === "expired" || item.status === "expired" ? "Expired" : "Expires"} ${formatWaitingTime(item.offerExpiresAt)}`);
    if (item.offerCompletedAt) offerParts.push(`Completed ${formatWaitingTime(item.offerCompletedAt)}`);
    if (item.offerEmailDelivery) offerParts.push(`Email ${item.offerEmailDelivery}`);
    if (item.offerEmailDelivery === "failed" && item.offerEmailFailureCategory) offerParts.push(`Failure ${String(item.offerEmailFailureCategory).replaceAll("_", " ")}`);
    if (item.offerEmailRetryAfterAt) offerParts.push(`Retry available after ${formatWaitingTime(item.offerEmailRetryAfterAt)}`);
    if (item.entryReference) offerParts.push(`Entry ${item.entryReference}`);
    offer.textContent = offerParts.join(" · ") || "—";
    const actions = document.createElement("td");
    if (item.status === "waiting") {
      const offerButton = actionButton("Offer place", () => openWaitingListAction(item, "offer"), "text-button");
      offerButton.disabled = currentRemainingPlaces < 1;
      if (offerButton.disabled) offerButton.title = "No race place is currently available";
      actions.append(offerButton);
    }
    if (item.status === "offered") {
      actions.append(actionButton("Cancel offer", () => openWaitingListAction(item, "cancel"), "text-button"));
      if (item.offerEmailDelivery === "failed") actions.append(actionButton("Retry email", async () => {
        if (!window.confirm(`Retry the existing offer email for ${item.firstName} ${item.lastName}? This does not create another offer or extend the original expiry.`)) return;
        const result = await prototype.retryWaitingPlaceOfferEmail(item.waitingListId);
        const message = result.ok
          ? result.emailDeliveryFailed ? "The retry failed. The original offer remains reserved until its existing expiry; cancel it if the place should be released now." : result.inProgress ? "An email retry is already in progress." : result.duplicate ? "The offer email was already sent; no duplicate was sent." : "The existing offer email was sent successfully. Its original expiry is unchanged."
          : result.code === "OFFER_EMAIL_RETRY_NOT_DUE" ? "The email provider has requested a delay before retrying. Try again after the time shown in the offer details." : "This email cannot be retried. Cancel the offer and create a fresh offer if appropriate.";
        showNotice(message, !result.ok || result.emailDeliveryFailed === true);
        await render();
      }, "text-button"));
    }
    if (["waiting", "offered"].includes(item.status)) actions.append(actionButton("Withdraw", () => openWaitingListAction(item, "withdraw"), "text-button danger-link"));
    if (item.entryReference && currentState.registrations.some((entry) => entry.id === item.registrationId)) {
      actions.append(actionButton("View entry", () => selectEntry(item.entryReference), "text-button"));
    }
    if (!actions.childElementCount) actions.textContent = "—";
    row.append(position, name, email, status, joined, offer, actions); rows.append(row);
  }
  document.querySelector("#waiting-list-empty").hidden = items.length > 0;
}
async function renderEmailHealth() {
  try {
    const result = await prototype.emailHealth(); const health = result?.health;
    if (!result?.ok || !health) { document.querySelector("#email-health-note").textContent = "Email health is unavailable."; return; }
    document.querySelector("#email-expected").textContent = health.expectedConfirmations;
    document.querySelector("#email-sent").textContent = health.initialConfirmations.sent;
    document.querySelector("#email-failed").textContent = health.initialConfirmations.failed;
    document.querySelector("#email-missing").textContent = health.initialConfirmations.missing;
    const backlog = health.failedCommunicationBacklog;
    const history = health.failedReceiptHistory;
    document.querySelector("#email-health-note").textContent = history
      ? `Outstanding failed entry confirmations: ${backlog}. Historical failed attempts: ${history.total}, including ${history.other} other communications. Review other messages separately before any resend.`
      : "Review the confirmation counts and message history before any resend.";
  } catch {
    document.querySelector("#email-health-note").textContent = "Email health is unavailable.";
  }
}
async function renderPrivateInvitations() {
  const section = document.querySelector("#private-access");
  section.hidden = !supportsManagedApi;
  if (!supportsManagedApi) return;
  const result = await prototype.privateInvitations();
  const list = document.querySelector("#private-invitation-list"); list.replaceChildren();
  if (!result.ok || !result.invitations.length) { const li = document.createElement("li"); li.textContent = result.ok ? "No private links created." : "Private links are unavailable."; list.append(li); return; }
  for (const invitation of result.invitations) {
    const li = document.createElement("li");
    const status = invitation.status ?? (invitation.revokedAt ? "Revoked" : "Active");
    const text = document.createElement("span"); text.textContent = `${invitation.kind.replaceAll("_", " ")} · ${status} · expires ${new Date(invitation.expiresAt).toLocaleString()}`;
    li.append(text);
    if (status === "Active") {
      li.append(actionButton("Expire now", async () => { const expired = await prototype.expirePrivateInvitation(invitation.id); showNotice(expired.ok ? "Private link expired." : `Link could not be expired: ${expired.code}`, !expired.ok); await renderPrivateInvitations(); }, "text-button"));
      li.append(actionButton("Revoke", async () => { const revoked = await prototype.revokePrivateInvitation(invitation.id); showNotice(revoked.ok ? "Private link revoked." : `Link could not be revoked: ${revoked.code}`, !revoked.ok); await renderPrivateInvitations(); }, "text-button danger-link"));
    } else if (status === "Used" && invitation.kind === "stripe_provider_proof") {
      li.append(actionButton("Revoke proof access", async () => { if (!window.confirm("Revoke this used provider-proof invitation?")) return; const revoked = await prototype.revokePrivateInvitation(invitation.id); showNotice(revoked.ok ? "Provider-proof access revoked." : `Link could not be revoked: ${revoked.code}`, !revoked.ok); await renderPrivateInvitations(); }, "text-button danger-link"));
    }
    list.append(li);
  }
}
async function renderAudit(item) {
  const list = document.querySelector("#entry-audit");
  const result = await prototype.audit(item.id);
  list.replaceChildren();
  if (!result.ok) { const li = document.createElement("li"); li.textContent = "Audit history is unavailable."; list.append(li); return; }
  for (const event of result.events) {
    const li = document.createElement("li");
    const action = String(event.action ?? "activity").replaceAll("_", " ");
    li.textContent = `${new Date(event.timestamp).toLocaleString()} — ${action}`;
    list.append(li);
  }
  if (!result.events.length) { const li = document.createElement("li"); li.textContent = "No audit events recorded for this test entry."; list.append(li); }
}
function filteredEntries() {
  const entries = queryRegistrations(currentState, { search: document.querySelector("#search").value, entry: document.querySelector("#entry-filter").value, payment: document.querySelector("#payment-filter").value });
  const declaration = document.querySelector("#declaration-filter").value;
  return declaration ? entries.filter((item) => item.declarationStatus === declaration) : entries;
}
function canRestorePlace(item) {
  return prototype.addDirectEntry && item.entryStatus === "place_released" &&
    item.paymentStatus === "refunded" && item.runner.email;
}

function renderPlaceTable(entries) {
  const rows = document.querySelector("#place-rows");
  rows.replaceChildren();
  for (const item of entries) {
    const row = rows.insertRow();
    const name = `${item.runner.firstName} ${item.runner.lastName}`;
    for (const value of [item.raceNumber ?? "—", name, item.runner.club || "—",
      (item.placeStatus === "none" ? item.entryStatus : item.placeStatus).replaceAll("_", " "),
      item.paymentStatus.replaceAll("_", " "), item.declarationStatus === "complete" ? "Complete" : "Required"]) {
      row.insertCell().textContent = value;
    }
    const actions = row.insertCell();
    const view = actionButton("Manage", () => selectEntry(item.testReference), "text-button");
    view.setAttribute("aria-label", `Manage ${name}`);
    actions.append(view);
    if (item.placeStatus === "confirmed") {
      const edit = actionButton("Edit", () => openCorrection(item), "text-button");
      edit.setAttribute("aria-label", `Edit runner details for ${name}`);
      actions.append(edit);
    }
    if (canWithdrawPlace(item)) {
      const remove = actionButton("Remove", () => openWithdrawal(item), "text-button");
      remove.setAttribute("aria-label", `Remove place for ${name}`);
      actions.append(remove);
    }
    if (canRestorePlace(item)) {
      const restore = actionButton("Restore place", () => openDirectPlace(item), "text-button");
      restore.setAttribute("aria-label", `Restore place for ${name}`);
      actions.append(restore);
    }
  }
}

function renderList() {
  const entries = filteredEntries(); const list = document.querySelector("#entrant-list"); list.replaceChildren();
  const placeEditor = Boolean(prototype.addDirectEntry);
  document.querySelector("#place-editor-toolbar").hidden = !placeEditor;
  document.querySelector("#place-table").hidden = !placeEditor || entries.length === 0;
  list.hidden = placeEditor;
  document.querySelector("#empty-state").hidden = entries.length > 0;
  if (placeEditor) {
    document.querySelector("#entries-title").textContent = "Registration places";
    document.querySelector("#add-place").disabled = currentRemainingPlaces < 1;
    renderPlaceTable(entries);
    return;
  }
  for (const item of entries) {
    const card = document.createElement("article"); card.className = "entrant-card";
    if (item.testReference === selectedReference) card.classList.add("entrant-card--selected");
    const heading = document.createElement("h3"); heading.textContent = `${item.runner.firstName} ${item.runner.lastName}`;
    const reference = document.createElement("p"); reference.className = "entrant-reference"; reference.textContent = item.testReference;
    if (item.transfer?.transferred) { const marker = document.createElement("span"); marker.className = "status-badge status-badge--info"; marker.textContent = "Transferred"; reference.append(" · ", marker); }
    const facts = document.createElement("dl"); facts.className = "entrant-facts";
    for (const [label, value] of [["Club", item.runner.club], ["Entry", item.entryStatus.replace("_", " ")], ["Payment", item.paymentStatus.replaceAll("_", " ")], ["Declaration", item.declarationStatus === "complete" ? "Complete" : "Required"], ["Race number", item.raceNumber ?? "Not assigned"]]) {
      const dt = document.createElement("dt"); dt.textContent = label; const dd = document.createElement("dd"); dd.textContent = value; facts.append(dt, dd);
    }
    const button = document.createElement("button"); button.className = "button button--quiet"; button.type = "button"; button.textContent = "View entry";
    button.addEventListener("click", () => selectEntry(item.testReference));
    card.append(heading, reference, facts, button); list.append(card);
  }
}
async function selectEntry(reference) {
  selectedReference = reference; history.replaceState(null, "", `dashboard.html?ref=${encodeURIComponent(reference)}`);
  await render(); document.querySelector("#entry-detail").scrollIntoView({ behavior: "smooth", block: "start" }); document.querySelector("#entry-detail").focus();
}
function renderDetail(item) {
  const panel = document.querySelector("#entry-detail"); panel.hidden = false;
  document.querySelector("#detail-title").textContent = `${item.runner.firstName} ${item.runner.lastName}`;
  document.querySelector("#detail-reference").textContent = item.testReference;
  const money = (value, currency = "gbp") => value == null ? "Not recorded" : `${new Intl.NumberFormat("en-GB", { style: "currency", currency: String(currency).toUpperCase() }).format(value / 100)} ${String(currency).toUpperCase()}`;
  const fields = { "Email address": item.runner.email, "Phone number": item.runner.phone, "Club": item.runner.club, "Race category": item.runner.genderCategory, "WFRA member?": item.runner.wfraMember ? "Yes (self-declared, not verified)" : "No", "WFRA membership number": item.runner.wfraMembershipNumber ?? "Not supplied", "Entry status": item.entryStatus.replace("_", " "), "Place status": item.placeStatus.replaceAll("_", " "), "Payment status": item.paymentStatus.replaceAll("_", " "), "Declaration": item.declarationStatus === "complete" ? `Complete · ${String(item.declarationCompletionMethod ?? "digital").replaceAll("_", " ")}` : "Required before the runner can start", "Cleared to start": item.clearedToStart ? "Yes" : "No", "Expected charge": money(item.pricing?.priceActuallyChargedPence ?? item.payment?.expectedAmountPence, item.payment?.currency), "Actual charge": money(item.payment?.actualPaidAmountPence, item.payment?.currency), "Waiting-list position": item.waitingListPosition ?? "Not applicable", "Race number": item.raceNumber ?? "Not assigned", "Emergency contact name": item.runner.emergencyName, "Emergency contact phone number": item.runner.emergencyPhone, "Price calculated by server": item.pricing?.priceActuallyChargedPence == null ? "Not recorded" : `£${(item.pricing.priceActuallyChargedPence / 100).toFixed(2)} · ${item.pricing.adjustmentReason}` };
  if (item.payment?.reservationReview) {
    const review = item.payment.reservationReview;
    Object.assign(fields, { "Payment review": review.status === "open" ? "Organiser action required; place remains reserved" : "Resolved",
      "Review due": new Date(review.dueAt).toLocaleString(),
      "Last payment check": review.lastCheckedAt ? `${new Date(review.lastCheckedAt).toLocaleString()} · ${review.lastCheckCode}` : "Not yet checked" });
  }
  if (item.transfer?.transferred) Object.assign(fields, { "Transfer count": item.transfer.count, "Original runner": item.transfer.originalRunnerName || "Historical runner record unavailable", "Previous runner": item.transfer.previousRunnerName || "Historical runner record unavailable", "Latest transfer": item.transfer.latestAt ? new Date(item.transfer.latestAt).toLocaleString() : "Time unavailable" });
  document.querySelector("#entry-details").replaceChildren(...Object.entries(fields).flatMap(([label, value]) => { const dt = document.createElement("dt"); dt.textContent = label; const dd = document.createElement("dd"); dd.textContent = value; return [dt, dd]; }));
  renderActions(item); renderMessages(item);
}
function actionButton(label, handler, className = "button button--quiet") {
  const button = document.createElement("button"); button.type = "button"; button.className = className; button.textContent = label; button.addEventListener("click", handler); return button;
}
function openWaitingListAction(item, action) {
  pendingWaitingListAction = { waitingListId: item.waitingListId, action };
  const runnerName = `${item.firstName} ${item.lastName}`.trim();
  document.querySelector("#waiting-list-action-title").textContent = action === "offer" ? "Offer a place to selected runner" : action === "cancel" ? "Cancel active offer" : "Withdraw from waiting list";
  document.querySelector("#waiting-list-action-runner").textContent = `${runnerName} · ${item.email}${item.currentPosition ? ` · current position ${item.currentPosition}` : ""}`;
  document.querySelector("#waiting-list-action-warning").textContent = action === "offer"
    ? "This manually selects this runner rather than the next person in queue. One available place will be reserved for 48 hours and the offer email will be sent immediately."
    : action === "cancel"
      ? "This revokes the offer link, releases its reserved place and returns the runner to their original queue order. No automatic cancellation email is sent; contact them directly if needed."
      : item.offerStatus === "offered"
      ? "This person has an active offer. Confirming will revoke its private link, cancel its capacity reservation and preserve the offer history. It will not automatically offer the place to somebody else."
      : "This preserves the record for audit, removes the person from future offers and recalculates the active queue positions.";
  document.querySelector("#confirm-waiting-list-action").textContent = action === "offer" ? "Send 48-hour offer" : action === "cancel" ? "Cancel offer" : "Withdraw from waiting list";
  document.querySelector("#confirm-waiting-list-action").className = action === "offer" ? "button" : "button danger-button";
  const reasonInput = document.querySelector("#waiting-list-action-reason");
  const reasonRequired = action === "offer" && Number(item.currentPosition) > 1;
  reasonInput.value = "";
  reasonInput.required = reasonRequired;
  document.querySelector("#waiting-list-action-reason-label").textContent = reasonRequired ? "Reason for bypassing queue (required)" : "Reason (optional)";
  document.querySelector("#waiting-list-action-dialog").showModal();
  reasonInput.focus();
}
function canWithdrawPlace(item) {
  return item.placeStatus === "confirmed" && ["successful", "fee_waived"].includes(item.paymentStatus) &&
    !["cancelled", "place_released", "withdrawn"].includes(item.entryStatus);
}

function openCorrection(item) {
  pendingCorrection = item;
  document.querySelector("#entry-correction-reference").textContent = item.testReference;
  document.querySelector("#entry-correction-phone").value = item.runner.phone ?? "";
  document.querySelector("#entry-correction-club").value = item.runner.club ?? "";
  document.querySelector("#entry-correction-gender").value = item.runner.gender ?? "";
  document.querySelector("#entry-correction-dob").value = item.runner.dateOfBirth ?? "";
  document.querySelector("#entry-correction-error").hidden = true;
  document.querySelector("#entry-correction-dialog").showModal();
  document.querySelector("#entry-correction-phone").focus();
}

function openWithdrawal(item) {
  document.querySelector("#operation-notice").hidden = true;
  pendingOrganiserWithdrawal = item;
  document.querySelector('#withdraw-entry-form button[type="submit"]').disabled = false;
  document.querySelector("#withdraw-entry-runner").textContent = `${item.runner.firstName} ${item.runner.lastName} · ${item.testReference}`;
  document.querySelector("#withdraw-entry-reason").value = "";
  document.querySelector("#withdraw-entry-error").hidden = true;
  document.querySelector("#withdraw-entry-dialog").showModal();
  document.querySelector("#withdraw-entry-reason").focus();
}

function renderActions(item) {
  const actions = document.querySelector("#entry-actions"); actions.replaceChildren();
  const available = availableOrganiserActions(item);
  if (canRestorePlace(item)) actions.append(actionButton("Restore place", () => openDirectPlace(item)));
  const refundRequest = currentState.refundRequests?.find((request) => request.registrationId === item.id && ["requested", "approved"].includes(request.status));
  if (item.canCheckWaitingListPayment && currentIntegrations.paymentsAvailable && prototype.checkWaitingListPayment) {
    actions.append(actionButton("Check Stripe payment", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      try {
        const result = await prototype.checkWaitingListPayment(item.id);
        const errors = {
          PAID_CAPACITY_CONFLICT: "Stripe shows a successful payment, but there is no free race place. Review capacity before trying again.",
          PAYMENT_NOT_CONFIRMED: "Stripe has yet to confirm a successful payment for this entry.",
          PAYMENT_MISMATCH: "The Stripe session does not match this entry. Check the payment in Stripe.",
          PAYMENT_REVIEW_REQUIRED: "Check this payment and any refunds or disputes in Stripe.",
          PAYMENT_REVIEW_CHANGED: "The entry changed during the check. Refresh the dashboard and try again.",
          PAYMENTS_UNAVAILABLE: "Could not verify the payment with Stripe. Check the payment directly in Stripe."
        };
        showNotice(result.ok
          ? result.emailDeliveryFailed ? "Payment and place confirmed. Confirmation email delivery failed." : "Stripe payment verified and race place confirmed."
          : errors[result.code] ?? "Could not check the payment.", !result.ok || result.emailDeliveryFailed);
        await render();
      } catch {
        showNotice("Could not finish checking the payment. Refresh the dashboard to see the latest entry status.", true);
      } finally {
        button.disabled = false;
      }
    }));
  }
  if (item.placeStatus === "confirmed" && item.declarationStatus === "pending") {
    actions.append(actionButton("Resend declaration email", async () => { const result = await prototype.resendDeclaration(item.id); showNotice(result.ok ? "Declaration email resent through the controlled development channel." : `Declaration email unavailable: ${result.code}`, !result.ok); await render(); }));
    actions.append(actionButton("Record paper declaration", async () => { if (!window.confirm("Confirm that the named runner signed the current paper declaration in person? This records an audited organiser action, not a digital signature.")) return; const result = await prototype.recordPaperDeclaration(item.id); showNotice(result.ok ? "Paper declaration recorded. Runner is cleared from the declaration perspective." : `Declaration could not be recorded: ${result.code}`, !result.ok); await render(); }));
  }
  if (item.placeStatus === "confirmed") {
    actions.append(actionButton("Edit runner details", () => openCorrection(item)));
    if (["successful", "fee_waived"].includes(item.paymentStatus)) actions.append(actionButton("Transfer entry", () => openTransferDialog(item)));
    actions.append(actionButton("Resend management link", async () => { const result = await prototype.resendManagementLink(item.id); showNotice(result.ok ? "A new management link was sent through the controlled development channel." : `Management link unavailable: ${result.code}`, !result.ok); await render(); }));
  }
  if (canWithdrawPlace(item)) {
    actions.append(actionButton("Withdraw runner", () => openWithdrawal(item), "button button--quiet danger-button"));
  }
  if (available.includes("race_number")) actions.append(actionButton(item.raceNumber ? "Change race number" : "Assign race number", () => {
    pendingRaceNumber = item.id;
    document.querySelector("#race-number-title").textContent = item.raceNumber ? "Change race number" : "Assign race number";
    document.querySelector("#race-number-reference").textContent = item.testReference;
    const input = document.querySelector("#race-number-value");
    input.value = item.raceNumber ?? "";
    document.querySelector("#race-number-dialog").showModal();
    input.focus();
  }));
  if (available.includes("remove_race_number")) actions.append(actionButton("Remove race number", async () => {
    if (!window.confirm(`Remove race number ${item.raceNumber} from ${item.testReference}? The released number becomes available for another entrant.`)) return;
    const result = await prototype.removeRaceNumber(item.id);
    showNotice(result.ok ? `Race number ${result.releasedRaceNumber} removed and available for another entrant.` : `Race number not removed: ${result.code}`, !result.ok);
    await render();
  }));
  if (available.includes("promote")) actions.append(actionButton("Promote from waiting list", async () => { const result = await prototype.promote(item.id); showNotice(result.ok ? `${item.testReference} promoted.` : `Promotion unavailable: ${result.code}`, !result.ok); await render(); }));
  if (item.providerProof && item.paymentStatus === "successful" && !refundRequest && currentState.environment === "production" && (currentState.phase3RegistrationState ?? "CLOSED") === "CLOSED" && currentIntegrations.stripe === "live") {
    actions.append(actionButton("Create controlled proof refund request", async () => { if (!window.confirm(`Create the refund request for controlled provider proof ${item.testReference}? This does not send money yet.`)) return; const result = await prototype.requestProviderProofRefund(item.id); showNotice(result.ok ? "Controlled provider-proof refund requested. Review and approve it before execution." : `Refund request could not be created: ${result.code}`, !result.ok); await render(); }));
  }
  const liveRefund = currentIntegrations.stripe === "live";
  const refundKind = liveRefund ? "live" : "test";
  if (refundRequest?.status === "requested") {
    actions.append(actionButton(`Approve full ${refundKind} refund`, async () => { const result = await prototype.decideRefund(refundRequest.id, "approve"); showNotice(result.ok ? `Full ${refundKind} refund approved. It has not been sent to Stripe yet.` : `Refund could not be approved: ${result.code}`, !result.ok); await render(); }));
    actions.append(actionButton("Reject refund request", async () => { const result = await prototype.decideRefund(refundRequest.id, "reject"); showNotice(result.ok ? "Refund request rejected." : `Refund could not be rejected: ${result.code}`, !result.ok); await render(); }, "button button--quiet danger-button"));
  }
  if (refundRequest?.status === "approved" && currentIntegrations.paymentsAvailable) actions.append(actionButton(`Execute approved full ${refundKind} refund`, async () => { if (!window.confirm(`Send a full Stripe ${refundKind} refund for ${item.testReference}? This will return real money when Stripe is live.`)) return; const result = await prototype.executeRefund(refundRequest.id); showNotice(result.ok ? `Full Stripe ${refundKind} refund completed and the place released.` : `The refund could not be processed: ${result.code}`, !result.ok); await render(); }));
  if (available.includes("cancel")) actions.append(actionButton("Cancel entry", async () => {
    if (item.raceNumber) {
      pendingCancellation = item.id;
      document.querySelector("#cancel-entry-reference").textContent = `${item.testReference} currently has race number ${item.raceNumber}.`;
      document.querySelector("#release-race-number").checked = true;
      document.querySelector("#cancel-entry-dialog").showModal();
      return;
    }
    if (!window.confirm(`Cancel synthetic entry ${item.testReference}?`)) return;
    await cancelEntry(item.id, false);
  }, "button button--quiet danger-button"));
  if (available.includes("messages")) actions.append(actionButton("Preview captured messages", () => { const preview = document.querySelector("#message-preview"); preview.hidden = false; preview.scrollIntoView({ behavior: "smooth", block: "nearest" }); }));
}

function openTransferDialog(item) {
  document.querySelector("#operation-notice").hidden = true;
  pendingTransfer = { id: item.id, runnerId: item.runnerId }; const form = document.querySelector("#organiser-transfer-form");
  form.querySelector('button[type="submit"]').disabled = false;
  const runner = item.runner; const values = { gender: "", firstName: runner.firstName, lastName: runner.lastName, email: runner.email, phone: runner.phone, addressLine1: runner.addressLine1, addressLine2: runner.addressLine2, city: runner.city, postcode: runner.postcode, dateOfBirth: runner.dateOfBirth, raceCategory: runner.raceCategory ?? runner.genderCategory, club: runner.club, wfraMember: runner.wfraMember ? "yes" : "no", wfraMembershipNumber: runner.wfraMembershipNumber, emergencyContactName: runner.emergencyName, emergencyContactPhone: runner.emergencyPhone };
  for (const [name, value] of Object.entries(values)) if (form.elements[name]) form.elements[name].value = value ?? "";
  form.elements.overrideCutoff.checked = false;
  document.querySelector("#organiser-transfer-error").hidden = true;
  document.querySelector("#transfer-entry-dialog").showModal();
}
async function cancelEntry(id, releaseRaceNumber) {
  const result = await prototype.cancel(id, releaseRaceNumber);
  const message = result.ok
    ? result.releasedRaceNumber ? `Synthetic entry cancelled. Race number ${result.releasedRaceNumber} released for another entrant.` : result.registration.raceNumber ? `Synthetic entry cancelled. Race number ${result.registration.raceNumber} retained.` : "Synthetic entry cancelled."
    : `Cancellation unavailable: ${result.code}`;
  showNotice(message, !result.ok); await render();
}
function renderMessages(item) {
  const messages = currentState.communications.filter((message) => message.registrationId === item.id); const list = document.querySelector("#entry-messages"); list.replaceChildren();
  for (const message of messages) {
    const li = document.createElement("li"); const strong = document.createElement("strong"); const label = String(message.template ?? "email").replaceAll("_", " ");
    const status = message.delivery === "sent" ? "Sent" : message.delivery === "failed" ? "Failed" : "Pending"; strong.textContent = `${label} — ${status}`;
    const detail = document.createElement("p"); const timestamp = message.createdAt ? new Date(message.createdAt).toLocaleString() : "Time unavailable"; const provider = message.providerReference ? ` · Provider reference ${message.providerReference}` : "";
    detail.textContent = `${timestamp} · Recipient ${message.intendedRecipientAddress || "not recorded"}${provider}`; li.append(strong, detail); list.append(li);
  }
  if (!messages.length) { const li = document.createElement("li"); li.textContent = "No email history is recorded for this entry."; list.append(li); }
}
function renderProgress() {
  const reference = currentState.testProgress.submittedReference;
  const entry = currentState.registrations.find((item) => item.testReference === reference);
  const checks = {
    submitted: Boolean(entry), payment: entry?.paymentStatus === "successful", visible: Boolean(entry && currentState.testProgress.organiserViewed),
    raceNumber: Boolean(entry?.raceNumber), managed: Boolean(entry && (entry.entryStatus === "cancelled" || (entry.entryStatus === "accepted" && entry.raceNumber))), reset: Boolean(currentState.testProgress.resetCompleted)
  };
  for (const item of document.querySelectorAll("#testing-progress [data-check]")) { const done = checks[item.dataset.check]; item.classList.toggle("is-complete", done); item.setAttribute("aria-label", `${done ? "Complete" : "Not complete"}: ${item.textContent}`); }
  const complete = Object.values(checks).every(Boolean); document.querySelector("#journey-complete").hidden = !complete;
}

for (const selector of ["#search", "#entry-filter", "#payment-filter", "#declaration-filter"]) document.querySelector(selector)?.addEventListener("input", renderList);
for (const selector of ["#waiting-list-search", "#waiting-list-filter"]) document.querySelector(selector)?.addEventListener("input", renderWaitingList);
document.querySelector("#offer-next-waiting-place")?.addEventListener("click", async () => {
  if (!window.confirm("Offer the available place to the next person on the waiting list? The place will be reserved for 48 hours and the runner will be emailed.")) return;
  const result = await prototype.offerNextWaitingPlace();
  const message = result.ok ? result.emailDeliveryFailed ? "The 48-hour offer was created, but email delivery failed. The place remains reserved until the existing expiry; retry or cancel it from the waiting-list row." : "The next waiting-list runner has been emailed a 48-hour place offer." : `A place offer could not be created: ${result.code}`;
  showNotice(message, !result.ok || result.emailDeliveryFailed === true);
  await render();
});
document.querySelector("#close-waiting-list-action")?.addEventListener("click", () => {
  pendingWaitingListAction = null;
  document.querySelector("#waiting-list-action-dialog").close();
});
document.querySelector("#waiting-list-action-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pendingWaitingListAction) return;
  const pending = pendingWaitingListAction;
  const reason = document.querySelector("#waiting-list-action-reason").value.trim();
  const result = pending.action === "offer"
    ? await prototype.offerWaitingPlace(pending.waitingListId, reason)
    : pending.action === "cancel"
      ? await prototype.cancelWaitingPlaceOffer(pending.waitingListId, reason)
      : await prototype.withdrawWaitingPlace(pending.waitingListId, reason);
  if (result.ok) {
    document.querySelector("#waiting-list-action-dialog").close();
    pendingWaitingListAction = null;
  }
  const success = pending.action === "offer"
    ? result.emailDeliveryFailed
      ? "The 48-hour offer was created, but email delivery failed. The reservation is active; review email health before taking further action."
      : "The selected runner has been emailed a 48-hour place offer."
    : pending.action === "cancel"
      ? "The offer was cancelled, its link was revoked, the reserved place was released and the runner returned to their original queue order."
      : result.activeOfferCancelled
      ? "The runner was withdrawn from the waiting list and their active offer was cancelled. The released place remains available for an organiser to offer."
      : "The runner was withdrawn from the waiting list and active queue positions were updated.";
  showNotice(result.ok ? success : `Waiting-list action unavailable: ${result.code}`, !result.ok || result.emailDeliveryFailed === true);
  await render();
});
document.querySelector("#close-withdraw-entry")?.addEventListener("click", () => {
  pendingOrganiserWithdrawal = null;
  document.querySelector("#withdraw-entry-dialog").close();
});
document.querySelector("#withdraw-entry-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!pendingOrganiserWithdrawal) return;
  const { id: registrationId, runner, runnerId } = pendingOrganiserWithdrawal;
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  const dialog = form.closest("dialog");
  const feedback = form.querySelector("#withdraw-entry-error");
  const reason = form.elements.reason.value.trim();
  const result = await runOrganiserOperation(form, feedback,
    () => prototype.organiserWithdrawEntry(registrationId, reason, runner.email, runnerId));

  if (!committedOperation(result, (entry) => entry.entryStatus === "withdrawn" && entry.placeStatus === "none")) {
    if (uncertainOperation(result)) {
      pendingOrganiserWithdrawal = null;
      await reconcileOrganiserOperation(registrationId, (item) => item.runnerId === runnerId && item.entryStatus === "withdrawn" && item.placeStatus === "none",
        result, feedback, dialog, "Withdrawal confirmed. The place was released. Email delivery is unverified.");
      return;
    }
    submit.disabled = false;
    setOperationFeedback(feedback, "Withdrawal failed. " + runnerMessageForCode(result.code) + operationReference(result), "error");
    feedback.focus();
    return;
  }

  pendingOrganiserWithdrawal = null;
  dialog.close();
  const warning = notificationNeedsReview(result);
  const message = "Runner withdrawn successfully. The place has been released. No refund has been issued."
    + (warning ? " Notification delivery requires attention." : result.notificationDelivery === "queued" ? " Notification email queued." : "");
  showOperationNotice(message + operationReference(result), warning ? "warning" : "success");
  await render().catch(() => {});
});
function openDirectPlace(item = null) {
  restoreSource = item;
  const form = document.querySelector("#direct-place-form");
  form.reset();
  const fields = document.querySelector("#direct-place-fields");
  fields.hidden = Boolean(item);
  for (const field of fields.querySelectorAll("input, select")) field.disabled = Boolean(item);
  document.querySelector("#direct-place-title").textContent = item ? "Restore place" : "Add runner";
  const runner = document.querySelector("#direct-place-runner");
  runner.hidden = !item;
  runner.textContent = item ? `${item.runner.firstName} ${item.runner.lastName} · ${item.testReference}` : "";
  document.querySelector("#direct-place-description").textContent = item
    ? "Confirm a new place using the saved runner details. The original refund stays on the old entry. No email is sent."
    : "Create a confirmed place with the fee waived. The runner can sign their declaration at check-in. No email is sent.";
  document.querySelector("#direct-place-error").hidden = true;
  document.querySelector("#direct-place-dialog").showModal();
}

document.querySelector("#add-place").addEventListener("click", () => openDirectPlace());
document.querySelector("#refresh-places").addEventListener("click", async () => {
  try {
    await render();
    showNotice("Registration places refreshed.");
  } catch {
    showNotice("Could not refresh registration places. Try again.", true);
  }
});
document.querySelector("#close-direct-place").addEventListener("click", () => document.querySelector("#direct-place-dialog").close());
document.querySelector("#direct-place-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const dialog = document.querySelector("#direct-place-dialog");
  const error = document.querySelector("#direct-place-error");
  const submit = document.querySelector("#save-direct-place");
  if (submit.disabled) return;
  const { reason, confirmFeeWaiver, ...fields } = Object.fromEntries(new FormData(form));
  const source = restoreSource;
  const input = source
    ? { restoreReference: source.testReference, expectedEmail: source.runner.email }
    : { runner: { ...fields, wfraMember: fields.wfraMember === "yes" } };
  const messages = {
    CAPACITY_FULL: "All places are now taken or reserved.",
    DUPLICATE_ACTIVE_ENTRY: "This email already has a confirmed or reserved place.",
    ACTIVE_WAITING_LIST_OFFER: "This runner has an outstanding offer. Resolve it in the waiting list first.",
    EXISTING_PAYMENT_REQUIRES_REVIEW: "Check the runner’s existing payment before confirming a place.",
    RESTORE_ENTRY_MISMATCH: "The runner on the original entry has changed. Refresh places and check the entry.",
    RESTORE_REFUNDED_ENTRY_REQUIRED: "The original entry must show Refunded and Place released.",
    RESTORED_ENTRY_NO_LONGER_ACTIVE: "This entry was previously restored, then removed. Check its history.",
    ORGANISER_ENTRY_REASON_REQUIRED: "Enter a reason for waiving the fee.",
    FORBIDDEN: "Sign in with an organiser account to change places."
  };
  submit.disabled = true;
  const cancel = document.querySelector("#close-direct-place");
  cancel.disabled = true;
  error.hidden = true;
  const keepOpen = (dismiss) => dismiss.preventDefault();
  dialog.addEventListener("cancel", keepOpen);
  try {
    const result = await prototype.addDirectEntry({ ...input, reason, confirmFeeWaiver: confirmFeeWaiver === "on" });
    if (!result.ok) {
      const labels = Object.fromEntries([...form.querySelectorAll("label > input, label > select")]
        .map((field) => [field.name, field.parentElement.textContent.trim()]));
      error.textContent = result.errors
        ? Object.entries(result.errors).map(([field, message]) => `${labels[field] ?? field} — ${message}`).join(" ")
        : messages[result.code] ?? "The place could not be confirmed. Refresh places before trying again.";
      error.hidden = false;
      return;
    }
    dialog.close();
    try {
      await selectEntry(result.reference);
      showNotice(`Place confirmed with the fee waived. ${result.declarationStatus === "complete" ? "Declaration complete." : "Declaration required at check-in."}`);
    } catch {
      showNotice("Place confirmed. Refresh places to see the updated list.", true);
    }
  } catch {
    error.textContent = "The connection failed. Close this form and refresh places to check whether it saved.";
    error.hidden = false;
  } finally {
    dialog.removeEventListener("cancel", keepOpen);
    submit.disabled = false;
    cancel.disabled = false;
  }
});
document.querySelector("#close-detail")?.addEventListener("click", () => { selectedReference = null; history.replaceState(null, "", "dashboard.html"); document.querySelector("#entry-detail").hidden = true; renderList(); });
document.querySelector("#reset-test")?.addEventListener("click", async () => { if (!window.confirm("Delete every synthetic test entry and reset the guided test?")) return; const result = await prototype.reset(); if (!result.ok) showNotice(result.message || "Reset failed.", true); else { selectedReference = null; history.replaceState(null, "", "dashboard.html"); showNotice("Test reset. There are now zero test entries."); } await render(); });
document.querySelector("#export-csv")?.addEventListener("click", async () => {
  try {
    const result = await prototype.csv();
    if (typeof result !== "string" && !result.ok) {
      const missing = result.incomplete?.map(({ reference, fields }) => `${reference} (${fields.join(", ")})`).join("; ");
      showNotice(missing ? `Complete timing details before exporting: ${missing}`
        : result.code === "NO_CONFIRMED_ENTRIES" ? "No confirmed paid or fee-waived places are available for timing export."
        : "The race-day CSV could not be downloaded.", true);
      return;
    }
    const csv = typeof result === "string" ? result : result.csv;
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = result.filename ?? "synthetic-registration-export.csv";
    link.click();
    URL.revokeObjectURL(url);
    if (result.missingGenderCount) showNotice(`Race-day CSV downloaded. ${result.missingGenderCount} entries have no separately recorded gender. Their original race category and full date of birth are included.`);
  } catch {
    showNotice("The race-day CSV could not be downloaded.", true);
  }
});
document.querySelector("#export-waiting-list-csv")?.addEventListener("click", async () => {
  const result = await prototype.waitingListCsv();
  if (!result.ok) { showNotice(`Waiting-list CSV unavailable: ${result.code}`, true); return; }
  const url = URL.createObjectURL(result.blob); const link = document.createElement("a"); link.href = url; link.download = result.filename; link.click(); URL.revokeObjectURL(url);
  showNotice("Private waiting-list CSV downloaded. Store it securely and share it only with authorised race organisers.");
});
document.querySelector("#export-private-workbook")?.addEventListener("click", async () => {
  const result = await prototype.privateWorkbook();
  if (!result.ok) { showNotice(`Private workbook unavailable: ${result.code}`, true); return; }
  const url = URL.createObjectURL(result.blob); const link = document.createElement("a"); link.href = url; link.download = result.filename; link.click(); URL.revokeObjectURL(url);
  showNotice("Private registration workbook downloaded. Store it securely and share it only with authorised race organisers.");
});
document.querySelector("#create-invitation")?.addEventListener("click", async () => {
  const expires = document.querySelector("#invitation-expiry");
  const kind = document.querySelector("#invitation-kind").value;
  if (!expires.value) expires.value = new Date(Date.now() + (kind === "stripe_provider_proof" ? 1 : 48) * 3_600_000).toISOString().slice(0, 16);
  const result = await prototype.createPrivateInvitation({ kind, expiresAt: new Date(expires.value).toISOString(), maximumUses: 1 });
  if (!result.ok) { showNotice(`Private link could not be created: ${result.code}`, true); return; }
  const url = new URL("./", window.location.href); url.searchParams.set("invite", result.token);
  if (kind === "stripe_provider_proof") url.searchParams.set("proof", "stripe");
  document.querySelector("#created-invitation-url").textContent = url.href;
  document.querySelector("#created-invitation").hidden = false;
  await renderPrivateInvitations();
});
document.querySelector("#keep-entry")?.addEventListener("click", () => { pendingCancellation = null; document.querySelector("#cancel-entry-dialog").close(); });
document.querySelector("#confirm-cancel-entry")?.addEventListener("click", async () => {
  if (!pendingCancellation) return;
  const id = pendingCancellation; const release = document.querySelector("#release-race-number").checked;
  pendingCancellation = null; document.querySelector("#cancel-entry-dialog").close(); await cancelEntry(id, release);
});
document.querySelector("#close-transfer-entry")?.addEventListener("click", () => { pendingTransfer = null; document.querySelector("#transfer-entry-dialog").close(); });
document.querySelector("#close-race-number")?.addEventListener("click", () => { pendingRaceNumber = null; document.querySelector("#race-number-dialog").close(); });
document.querySelector("#race-number-form")?.addEventListener("submit", async (event) => {
  event.preventDefault(); if (!pendingRaceNumber) return;
  const registrationId = pendingRaceNumber; const value = event.currentTarget.elements.raceNumber.value;
  const result = await prototype.assign(registrationId, value);
  if (result.ok) { pendingRaceNumber = null; document.querySelector("#race-number-dialog").close(); }
  showNotice(result.ok ? `Race number ${value} assigned.` : `Race number not changed: ${result.code}`, !result.ok);
  await render();
});
document.querySelector("#close-entry-correction")?.addEventListener("click", () => { pendingCorrection = null; document.querySelector("#entry-correction-dialog").close(); });
document.querySelector("#entry-correction-form")?.addEventListener("submit", async (event) => {
  event.preventDefault(); if (!pendingCorrection) return;
  const { id: registrationId, runner } = pendingCorrection;
  const data = Object.fromEntries(new FormData(event.currentTarget));
  if (!data.gender) delete data.gender;
  if (!data.dateOfBirth) delete data.dateOfBirth;
  if (prototype.addDirectEntry) data.expected = { runnerId: runner.id, phone: runner.phone ?? "", club: runner.club ?? "", gender: runner.gender ?? "", dateOfBirth: runner.dateOfBirth ?? "" };
  const submit = event.submitter;
  const error = document.querySelector("#entry-correction-error");
  error.hidden = true;
  submit.disabled = true;
  try {
    const result = await prototype.correctEntry(registrationId, data);
    if (!result.ok) {
      error.textContent = result.code === "ENTRY_CHANGED"
        ? "This entry changed since you opened it. Cancel and refresh places before editing."
        : result.code === "INVALID_CORRECTION"
          ? "Enter a phone number and keep both fields within the displayed length limits."
          : "Could not save the runner’s details.";
      error.hidden = false;
      return;
    }
    pendingCorrection = null;
    document.querySelector("#entry-correction-dialog").close();
    await render();
    showNotice("Runner details updated.");
  } catch {
    const message = "Could not refresh the entry. Check its latest details before trying again.";
    if (pendingCorrection) { error.textContent = message; error.hidden = false; }
    else showNotice(message, true);
  } finally {
    submit.disabled = false;
  }
});
document.querySelector("#organiser-transfer-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('button[type="submit"]');
  if (!pendingTransfer || submit.disabled || !window.confirm("Transfer this race place to the replacement runner? The previous runner’s secure links and declaration will be revoked.")) return;

  const dialog = form.closest("dialog");
  const feedback = form.querySelector("#organiser-transfer-error");
  const { id, runnerId } = pendingTransfer;
  const data = Object.fromEntries(new FormData(form));
  data.wfraMember = data.wfraMember === "yes";
  const overrideCutoff = form.elements.overrideCutoff.checked;
  delete data.overrideCutoff;
  const result = await runOrganiserOperation(form, feedback,
    () => prototype.organiserTransfer(id, { runner: data, overrideCutoff, expectedRunnerId: runnerId }));

  const isReplacement = (item) => item.placeStatus === "confirmed"
    && item.runner.email.toLowerCase() === data.email.trim().toLowerCase()
    && item.runner.firstName === data.firstName.trim() && item.runner.lastName === data.lastName.trim();
  if (!committedOperation(result, isReplacement)) {
    if (uncertainOperation(result)) {
      pendingTransfer = null;
      await reconcileOrganiserOperation(id, (item) => item.runnerId !== runnerId && isReplacement(item),
        result, feedback, dialog, "Transfer confirmed. The replacement runner holds the place. Email delivery is unverified.");
      return;
    }
    submit.disabled = false;
    const reason = Object.values(result.errors ?? {})[0] ?? (result.code === "ORGANISER_OVERRIDE_REQUIRED"
      ? "The normal transfer cutoff has passed. Review the details and explicitly select the organiser cutoff override to proceed."
      : runnerMessageForCode(result.code));
    setOperationFeedback(feedback, "Transfer failed. " + reason + operationReference(result), "error");
    feedback.focus();
    return;
  }

  pendingTransfer = null;
  dialog.close();
  const warning = notificationNeedsReview(result);
  const message = "Entry transferred successfully. The replacement runner now holds the existing race place."
    + (warning ? " Notification delivery requires attention."
      : result.replacementNotification === "queued" ? " Confirmation email queued." : " The replacement runner now needs to sign their declaration.");
  showOperationNotice(message + operationReference(result), warning ? "warning" : "success");
  await render().catch(() => {});
});
document.querySelector("#dismiss-operation-notice")?.addEventListener("click", () => { document.querySelector("#operation-notice").hidden = true; });
prototype.subscribe(() => render());
