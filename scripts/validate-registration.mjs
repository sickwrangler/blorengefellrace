import fs from "node:fs";
import { execFileSync } from "node:child_process";

const files = ["registration/index.html", "registration/dashboard.html", "registration/payment-return.html", "registration/declaration.html", "registration/manage.html", "registration/declaration.mjs", "registration/manage.mjs", "registration/prototype.css", "registration/runner.mjs", "registration/runner-flow.mjs", "registration/runner-errors.mjs", "registration/payment-return.mjs", "registration/payment-state.mjs", "registration/dashboard.mjs", "registration/organiser-view.mjs", "registration/prototype-client.mjs", "registration/preview-repository.mjs", "registration/registration-core.mjs", "registration/fixtures.json", "registration/server/service.mjs", "registration/server/api.mjs", "registration/server/auth.mjs", "registration/server/adapters.mjs", "registration/server/private-export.mjs", "registration/server/phase3-domain.mjs", "registration/server/phase3-integrations.mjs", "registration/server/phase3-service.mjs", "registration/server/order-service.mjs", "registration/server/development-email.mjs", "registration/server/email-templates.mjs", "registration/server/repositories.mjs", "api/package.json", "api/src/private-workbook.mjs", "api/src/storage.mjs", "api/src/providers.mjs", "api/src/functions/registration.mjs", "scripts/prepare-registration-api.mjs", "scripts/prepare-registration-development-routes.mjs", "scripts/start-registration-prototype.mjs", "scripts/start-registration-phase2.mjs", "scripts/reset-registration-phase2.mjs", "scripts/backup-registration-phase2.mjs", "scripts/restore-registration-phase2.mjs"];
files.push("registration/declarations.mjs", "registration/localisation.cy.mjs", "registration/start-list.html", "registration/start-list.mjs", "registration/server/phase3-integrations.mjs", "registration/server/phase3-service.mjs", "registration/server/development-email.mjs", "registration/server/email-templates.mjs", "api/src/providers.mjs");
const errors = [];
for (const file of files) if (!fs.existsSync(file)) errors.push(`Missing ${file}`);
for (const file of files.filter((name) => name.endsWith(".mjs"))) {
  try { execFileSync(process.execPath, ["--check", file], { stdio: "pipe" }); } catch { errors.push(`JavaScript syntax failed: ${file}`); }
}
for (const htmlFile of ["registration/index.html", "registration/dashboard.html", "registration/payment-return.html", "registration/declaration.html", "registration/manage.html"]) {
  const html = fs.readFileSync(htmlFile, "utf8");
  for (const required of ["<meta name=\"viewport\"", "skip-link"]) if (!html.includes(required)) errors.push(`${htmlFile} missing ${required}`);
  if (!/(development|synthetic|test)/i.test(html)) errors.push(`${htmlFile} does not disclose its non-production context`);
  if (!/<title>[^<]+<\/title>/.test(html)) errors.push(`${htmlFile} missing title`);
}
const runnerPage = fs.readFileSync("registration/index.html", "utf8");
for (const required of ["Development · Closed", "takes no money", "dateOfBirth", "addressLine1", "postcode", ">Male / Open<", "acceptTerms", "acceptPrivacy", "acceptDeclaration", "declarationName", "Emergency contact phone number"])
  if (!runnerPage.includes(required)) errors.push(`Runner prototype missing: ${required}`);
for (const required of ["Stage 1 of 4", "Add runner to order", "Add another runner", "View organiser test area", "Start a test registration", "Continue to payment"])
  if (!runnerPage.includes(required)) errors.push(`Runner journey is missing: ${required}`);
if (runnerPage.includes("View payment status")) errors.push("Runner journey still shows View payment status before payment");
for (const retired of ["Affiliated with UK Athletics?", "UK Athletics membership number", "name=\"affiliated\"", "name=\"membershipNumber\"", "name=\"travelMethod\""])
  if (runnerPage.includes(retired)) errors.push(`Runner journey still renders retired field: ${retired}`);
if (/lang(?:uage)?[- ]?toggle|Cymraeg/i.test(runnerPage)) errors.push("Runner journey unexpectedly includes a language toggle");
const client = fs.readFileSync("registration/prototype-client.mjs", "utf8");
if (!client.includes("PRODUCTION_CLOSED") || !client.includes("canTest")) errors.push("Production-closed client guard is missing");
if (/searchParams\.get\(["'](?:mode|state|open|environment)["']\)|querySelector\([^)]*mode/i.test(client)) errors.push("A URL/query override could alter registration mode");
if (!client.includes('URLSearchParams(window.location.search).get("invite")') || !client.includes('"x-private-invitation"')) errors.push("Purpose-bound private invitation forwarding is missing");
const allSource = files.map((file) => fs.readFileSync(file, "utf8")).join("\n");
for (const forbidden of ["stripe.com", "paypal.com", "sendgrid", "mailgun", "connectionString", "AZURE_STATIC_WEB_APPS_API_TOKEN"])
  if (allSource.toLowerCase().includes(forbidden.toLowerCase())) errors.push(`Unexpected external/credential integration: ${forbidden}`);
const entryPage = fs.readFileSync("enter.html", "utf8");
// Between events, the next race is announced but the registration service still relates to 2026.
if (!entryPage.includes("Entries open in September 2027") || !entryPage.includes("Entries are not open.")) errors.push("Public entry page must show the 2027 pre-opening announcement");
if (/href=["']registration\/(?:index|start-list)\.html["']/i.test(entryPage) || /data-registration-(?:opening-message|entry-action)/i.test(entryPage)) errors.push("The 2027 entry page must not expose the 2026 registration journey or live status");
if (/google\.com\/forms|google-form-iframe|Previous registration form/i.test(entryPage)) errors.push("Public entry page still contains the retired Google registration form");
const fixtures = JSON.parse(fs.readFileSync("registration/fixtures.json", "utf8"));
if (fixtures.some((fixture) => fixture.runner?.email && !/@(example\.(com|org|net)|[^@]+\.invalid)$/i.test(fixture.runner.email))) errors.push("Fixture contains a non-synthetic email");
const repository = fs.readFileSync("registration/preview-repository.mjs", "utf8");
if (!repository.includes('STORAGE_KEY = "blorenge-registration-preview"') || !repository.includes("SCHEMA_VERSION = 3")) errors.push("Shared preview storage contract is missing");
const dashboard = fs.readFileSync("registration/dashboard.html", "utf8");
for (const required of ["Development · Closed", "Private access", "create-invitation", "Development test checklist", "Technical details", "Reset test", "There are no test entries", "Also release race number?", "available for another entrant", "Audit history", "entry-audit"])
  if (!dashboard.includes(required)) errors.push(`Dashboard workflow is missing: ${required}`);
if (!dashboard.includes("prototype-pending") || !dashboard.includes('location.replace("../404.html")')) errors.push("Production organiser redirect/hidden guard is missing");
const prototypeCss = fs.readFileSync("registration/prototype.css", "utf8");
if (!prototypeCss.includes("[hidden]") || !prototypeCss.includes("display: none !important")) errors.push("Hidden stage controls can be exposed by button display styles");
if (dashboard.includes("dashboard-table") || prototypeCss.includes("min-width: 72rem")) errors.push("Organiser view retains a clipped wide table");
const runnerScript = fs.readFileSync("registration/runner.mjs", "utf8");
for (const id of ["start-test", "reset-test", "details-continue", "race-back", "race-continue", "review-back", "submit-test", "continue-payment"])
  if (!runnerScript.includes(`\"#${id}\"`)) errors.push(`Runner button lacks a handler: ${id}`);
const paymentReturnScript = fs.readFileSync("registration/payment-return.mjs", "utf8");
for (const id of ["retry-payment", "refresh-payment"])
  if (!paymentReturnScript.includes(`\"#${id}\"`)) errors.push(`Payment-return button lacks a handler: ${id}`);
const dashboardScript = fs.readFileSync("registration/dashboard.mjs", "utf8");
for (const id of ["close-detail", "reset-test", "export-csv", "keep-entry", "confirm-cancel-entry", "close-race-number", "race-number-form", "close-entry-correction", "entry-correction-form"])
  if (!dashboardScript.includes(`\"#${id}\"`)) errors.push(`Organiser button lacks a handler: ${id}`);
for (const required of ["Remove race number", "removeRaceNumber", "releaseRaceNumber"])
  if (!dashboardScript.includes(required)) errors.push(`Organiser race-number workflow is missing: ${required}`);
const phase2 = fs.readFileSync("registration/server/service.mjs", "utf8") + fs.readFileSync("registration/server/api.mjs", "utf8");
for (const required of ["IDEMPOTENCY_KEY_REQUIRED", "confirmationTokenHash", "race_number_removed", "record_anonymised", "csvFormulaSafe", "/api/v2/organiser/"])
  if (!phase2.includes(required)) errors.push(`Phase 2 server boundary is missing: ${required}`);
const phase3 = fs.readFileSync("registration/server/phase3-domain.mjs", "utf8");
for (const required of ["PRIVATE_LIVE", "CLOSED_FINAL", "waiting_list_offer", "transferCutoffUtc", "refundCutoffUtc", "declarationVersion", "DUPLICATE_RACE_NUMBER", "MANAGEMENT_TOKEN_INVALID"])
  if (!phase3.includes(required)) errors.push(`Phase 3 foundation is missing: ${required}`);
const phase3b = fs.readFileSync("registration/server/phase3-integrations.mjs", "utf8") + fs.readFileSync("registration/server/phase3-service.mjs", "utf8") + fs.readFileSync("registration/server/development-email.mjs", "utf8");
for (const required of ["CHECKOUT_RESERVATION_MINUTES = 30", "stripe_checkout_created", "verifyWebhook", "INVALID_WEBHOOK_SIGNATURE", "amount_or_currency_mismatch", "executeApprovedStripeRefund", "redirected_safe_recipient", "waiting_list_reminder"])
  if (!phase3b.includes(required)) errors.push(`Phase 3B integration boundary is missing: ${required}`);
const phase3b3 = fs.readFileSync("registration/server/order-service.mjs", "utf8");
for (const required of ["DEFAULT_MAX_RUNNERS_PER_ORDER = 5", "GROUP_CAPACITY_UNAVAILABLE", "digital_remote", "paper_in_person", "DUPLICATE_ORDER_EMAIL", "createOrderCheckoutSession", "declarationReminders", "buildPublicStartList", "publicStartList"])
  if (!phase3b3.includes(required)) errors.push(`Phase 3B.3 order boundary is missing: ${required}`);
const startListPage = fs.readFileSync("registration/start-list.html", "utf8");
const startListScript = fs.readFileSync("registration/start-list.mjs", "utf8");
for (const required of ["Start list", "Rhestr gychwyn", "Confirmed runners", "Runner", "Club", "Category", "Race no."])
  if (!startListPage.includes(required)) errors.push(`Public start list is missing: ${required}`);
if (!startListScript.includes('fetch("/api/v4/start-list"') || !startListScript.includes("textContent")) errors.push("Public start list does not use the minimised read-only API safely");
const publicFieldAllowlist = ["runnerName", "club", "category", "raceNumber"];
if (publicFieldAllowlist.some((field) => /email|phone|address|postcode|birth|emergency|membership|payment|declaration|token|order/i.test(field))) errors.push("Public start-list field allowlist is invalid");
const runnerAndPlan = `${runnerPage}\n${fs.readFileSync("docs/registration-phase3-plan.md", "utf8")}`;
for (const forbidden of ["Email me about future races", "marketing consent checkbox", "future-contact consent"])
  if (runnerAndPlan.includes(forbidden)) errors.push(`Future-marketing control remains in scope: ${forbidden}`);
const staticConfig = fs.readFileSync("staticwebapp.config.json", "utf8");
for (const blocked of ["/registration/server/*", "/registration/fixtures.json", "/api/src/*", "/api/package.json", "/api/package-lock.json", "/infrastructure/*", "/docs/internal/*", "/tests/*"])
  if (!staticConfig.includes(blocked)) errors.push(`Preview source route is not blocked: ${blocked}`);
const developmentRoutes = fs.readFileSync("scripts/prepare-registration-development-routes.mjs", "utf8");
for (const protectedRoute of ["/registration/dashboard.html", "/api/v2/organiser/*", "/api/v3/organiser/*", "/api/v4/organiser/*", '"organiser"', "/.auth/login/aad"])
  if (!developmentRoutes.includes(protectedRoute)) errors.push(`Cloud organiser boundary is missing: ${protectedRoute}`);
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
console.log("Validated registration state guards, synthetic fixtures, HTML/mobile source, JavaScript syntax and external-service boundaries.");
