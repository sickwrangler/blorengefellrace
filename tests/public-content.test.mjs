import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("route guide presents the requested seven photographed stages", () => {
  const html = fs.readFileSync("route.html", "utf8");
  assert.equal((html.match(/class="route-step"/g) ?? []).length, 7);
  for (const label of ["The start", "The tunnel", "The incline", "The scramble", "The trig", "The muddy descent", "The final decline"]) {
    assert.ok(html.includes(label), `missing route stage: ${label}`);
  }
  for (const photo of ["route-start", "route-tunnel", "route-tramroad", "route-ascent", "route-trig", "route-muddy-descent", "route-finish"]) {
    assert.ok(html.includes(`data-photo-id="${photo}"`), `missing route photograph: ${photo}`);
  }
  assert.ok(html.includes('class="route-intro__image" src="images/generated/photos/route-steep-climb.jpg"'));
  assert.match(html, /The incline[\s\S]*?data-photo-id="route-tramroad"/);
  assert.match(html, /The scramble[\s\S]*?data-photo-id="route-ascent"/);
  assert.match(html, /The muddy descent[\s\S]*?data-photo-id="route-muddy-descent"/);
  assert.equal(html.includes("route-character"), false);
  assert.equal(html.includes("Course character"), false);
});

test("Recce and Kit Swap are Information sub-pages rather than primary links", () => {
  const navigation = fs.readFileSync("components/navbar/navbar.html", "utf8");
  assert.equal(navigation.includes('href="/recce.html"'), false);
  assert.equal(navigation.includes('href="/kit-swap.html"'), false);
  assert.ok(navigation.includes('class="nav-enter"'));

  for (const file of ["info.html", "recce.html", "kit-swap.html"]) {
    const html = fs.readFileSync(file, "utf8");
    assert.ok(html.includes('class="tabs"'), `${file} has no Information tab navigation`);
    assert.ok(html.includes('href="info.html#travel"'));
    assert.ok(html.includes('href="info.html#kit"'));
    assert.ok(html.includes('href="recce.html"'));
    assert.ok(html.includes('href="kit-swap.html"'));
    assert.ok(!html.includes('href="info.html#race-report"'));
    assert.ok(!html.includes('href="info.html#stats"'));
  }
});

test("shared navigation uses equal-height link boxes without active-border movement", () => {
  const css = fs.readFileSync("components/navbar/navbar.css", "utf8");
  assert.match(css, /--nav-item-height:2\.75rem/);
  assert.match(css, /\.nav-links li \{[^}]*height:var\(--nav-item-height\)/);
  assert.match(css, /\.nav-links a \{[^}]*height:100%[^}]*border:0/);
  assert.match(css, /\.nav-links a::after \{[^}]*position:absolute[^}]*height:\.2rem/);
  assert.match(css, /\.nav-links \.nav-enter::after \{[^}]*display:none/);
  assert.match(css, /--nav-item-height-mobile:3\.35rem/);
});

test("Recce and Kit Swap use the restrained responsive content-image layout", () => {
  const css = fs.readFileSync("style.css", "utf8");
  assert.match(css, /\.managed-image--content \{[^}]*width:\s*min\(100%, 38rem\)[^}]*justify-self:\s*start/);
  assert.match(css, /\.managed-image--content img \{[^}]*max-height:\s*21\.375rem[^}]*aspect-ratio:\s*16 \/ 9[^}]*object-fit:\s*cover/);
  for (const file of ["recce.html", "kit-swap.html"]) {
    const html = fs.readFileSync(file, "utf8");
    assert.match(html, /class="managed-image managed-image--content"/, file);
    assert.doesNotMatch(html, /class="managed-image managed-image--hero"/, file);
    assert.ok(html.indexOf('class="managed-image managed-image--content"') > html.indexOf('class="reading-width"'), `${file} image should follow its text`);
  }
});

test("2027 public announcement is independent of the 2026 registration API", () => {
  for (const file of ["index.html", "enter.html"]) {
    const html = fs.readFileSync(file, "utf8");
    assert.ok(html.includes("Saturday 27 November 2027"), file);
    assert.ok(html.includes("1:00 pm"), file);
    assert.ok(html.includes("Entries are not open."), file);
    assert.ok(html.includes("Entries open in September 2027"), file);
    assert.ok(html.includes("£6 standard · £4 WFRA"), file);
    assert.ok(html.includes("120 runners"), file);
    assert.doesNotMatch(html, /data-registration-(?:opening-message|entry-action)/);
    assert.doesNotMatch(html, /href=["'](?:\/)?registration\/(?:index|start-list)\.html/);
    assert.match(html, /info\.html#fell-racing/);
  }
  const legacy = fs.readFileSync("registration/index.html", "utf8");
  assert.match(legacy, /This registration service relates to the 2026 event/);
});

test("2026 results are confirmed without changing the historic results table", () => {
  const html = fs.readFileSync("result.html", "utf8");
  const section = html.slice(html.indexOf('id="results-2026"'), html.indexOf('Historical results'));
  assert.match(section, /Confirmed<\/strong> 28 November 2026 · 91 finishers/);
  assert.doesNotMatch(section, /provisional|pending timing verification/i);
  assert.match(section, /Samuel Gunning · 32:57\.5/);
  assert.equal((section.match(/<tr><td>/g) ?? []).length, 91);
});

test("fell racing guidance is visible first and linked from all Information pages", () => {
  for (const file of ["info.html", "recce.html", "kit-swap.html"]) {
    const html = fs.readFileSync(file, "utf8");
    assert.match(html, /href="info\.html#fell-racing"/);
  }
  const info = fs.readFileSync("info.html", "utf8");
  assert.match(info, /id="fell-racing" class="tab-content active"/);
  assert.match(info, /Using GPS to navigate during the race is prohibited/);
  assert.match(info, /stop to help and alert an official/);
  assert.match(info, /Bring every item on the/);
  assert.match(info, /report to the finish/);
});

test("route page gives checkpoints priority and distinguishes advance maps from navigation", () => {
  const page = fs.readFileSync("route.html", "utf8");
  const script = fs.readFileSync("route-map.js", "utf8");
  assert.match(page, /SO 26985 11848 · 558 m/);
  assert.match(page, /SO 28400 12369 · 300 m/);
  assert.match(page, /suggested line is based on the 2026 route/);
  assert.match(page, /not for navigation while competing/);
  assert.ok(page.indexOf('id="course-map"') < page.indexOf('id="route-guide-title"'));
  assert.match(script, /51\.80049, -3\.06025/);
  assert.match(script, /51\.80536, -3\.03984/);
  assert.match(script, /dashArray: "8 6"/);
});
