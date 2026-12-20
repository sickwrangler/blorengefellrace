# Page and component guide

## Page map

| File | User-facing purpose | Main dependencies |
|---|---|---|
| `index.html` | Homepage, 2027 event summary and fell-race expectations, race character and environmental content | Global CSS, analytics, weather script, YouTube, images |
| `enter.html` | 2027 entry facts and September opening announcement (off-season holding page) | Global CSS, analytics |
| `result.html` | Current and historical race results | Global/results CSS, OpenSheet, published Google Sheet |
| `route.html` | 2027 planning information, checkpoints, interactive/static reference maps, 2026 GPX and route guide | Global/route CSS, Leaflet, `route-map.js`, GPX and photographs |
| `recce.html` | Public details for the pre-race route walk and litter pick | Global CSS and the central image catalogue |
| `kit-swap.html` | Public guidance for the informal race-day kit swap | Global CSS and the central image catalogue |
| `info.html` | Fell racing expectations, travel and full kit guidance in tabs | Global/info/winners CSS, tab JavaScript and images |
| `privacy.html` | Privacy policy | Global CSS |
| `404.html` | Branded not-found page | Global CSS |
| `registration/index.html` | 2026 runner order and entry journey, gated by production operational state; not connected to the 2027 announcement | Managed registration API, Stripe Checkout |
| `registration/payment-return.html` | Reads reconciled server payment state after Stripe returns | Managed registration API |
| `registration/manage.html` | Secure runner management, transfer and refund request journey | Managed registration API, ACS recovery email |
| `registration/declaration.html` | Secure declaration completion | Managed registration API |
| `registration/start-list.html` | Public minimised projection of confirmed entrants | `/api/v4/start-list` |
| `registration/dashboard.html` | Entra/`organiser`-protected operations UI | Managed organiser APIs |

## Shared components

`components/navbar/navbar.html` contains the logo and the four primary destinations: Results, Route, Info and the aligned Enter action. Recce and Kit Swap remain dedicated pages but appear in the same Information tab row as Fell racing, Travel and Kit list. The compact mobile menu uses two columns. Every top-level page embeds the primary navigation in an iframe with class `nav-iframe`; the component posts its open or closed height to the parent page and `script.js` safely applies that height.

`components/footer/footer.html` contains the contact address, privacy link and WFRA banner. Every top-level page embeds it in an iframe with class `footer-iframe`.

Iframe content is a separate document, so parent-page CSS does not automatically apply inside it. Keep component-specific presentation in the CSS file beside the component, and use `target="_top"` for links which must replace the full page.

## Design system

The reusable tokens live at the top of `style.css` as CSS custom properties:

- landscape colours: `--colour-forest`, `--colour-paper`, `--colour-ink`, `--colour-bracken`, `--colour-moss` and stone neutrals;
- type: `--font-display` for editorial headings and `--font-body` for readable text;
- spacing: `--space-1` through `--space-9`;
- widths: `--content-width` and `--reading-width`;
- details: `--border`, `--radius-small` and `--radius`.

New pages should use `page-shell` for their main width and vertical rhythm, `page-heading` for the opening hierarchy, `reading-width` for long prose, `actions` plus `button` for key links, and `notice` for important status text. Use `story-section`, `story-grid` and `story-media` only where an editorial image-and-text sequence is useful; avoid turning ordinary content into collections of cards.

## Styling responsibilities

| File | Responsibility |
|---|---|
| `style.css` | Tokens, global type and elements, shared page patterns, homepage, tabs and responsive rules |
| `style_info.css` | Information header, travel, kit, statistics and report layout |
| `style_results.css` | Collapsible result groups and horizontally scrollable tables |
| `style_route.css` | Route introduction, map and alternating route sequence |
| `route-map.js` | Shows the start, two checkpoints and suggested GPX line in Leaflet, with route/tile failure states |
| `photo-manager.js` | Applies the photo manifest to composed image slots and ordered galleries |
| `style_winners.css` | Historical podium, category and team presentation |
| `components/navbar/navbar.css` | Desktop and mobile navigation |
| `components/footer/footer.css` | Footer layout |

The principal breakpoints are 48rem for compact/tablet layouts and 64rem for the full homepage hero. All layouts are single-column by default.

## Images

The main editorial catalogue is `data/photos/manifest.json`; metadata-stripped display derivatives are under `images/generated/photos/`. Source photographs remain outside that generated directory and must never be overwritten by the build. See `docs/photo-management.md` before adding, reassigning or retiring a photograph.

Give content photographs meaningful alternative text, use an empty alternative for genuinely decorative images, add intrinsic width and height, and lazy-load below-the-fold media. Use `object-fit: cover` only with a deliberate container height and check faces, runners and landscape landmarks at narrow and wide widths.

## JavaScript

- `script.js` manages the responsive navigation iframe height and can consume live registration status when pages opt in; the 2027 holding pages do not opt in.
- `info.html` contains the small tab controller, including URL-fragment support.
- `result.html` retains the existing result sources and contains table rendering and disclosure behaviour.
- Analytics initialization remains inline on the existing public pages.

## Content ownership

| Content | Source of truth |
|---|---|
| General event wording, dates, times and public links | HTML files in this repository |
| Historical results | Public Google Sheet exposed through OpenSheet |
| 2025 results | Published Google Sheet CSV |
| Public opening announcement | `index.html` and `enter.html` (2027 public announcement, deliberately independent of the 2026 live API) |
| Live registration state, capacity, runners, orders and audit | Production `RegistrationProduction` Table partition via the managed API |
| Public start list | Server-generated privacy-minimised projection of paid/confirmed production registration data |
| Confirmed route, map and GPX | `route.html`, `route-map.js` and `downloads/blorenge-fell-race-2026.gpx` |
| Editorial photo catalogue | `data/photos/manifest.json` |
