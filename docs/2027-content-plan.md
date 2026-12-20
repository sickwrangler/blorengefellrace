# 2027 website preparation

## Confirmed by the race organiser

- Saturday 27 November 2027, 1:00 pm.
- Entries are not open; they open in September 2027. No exact day/time announced.
- Entry fee £6 standard / £4 WFRA, 120 runners, minimum age 16.
- 2026 public results are confirmed. Remove the provisional status and timing-verification wording only; preserve names, times, positions, awards and historical results.
- Website map should include a suggested line, not imply the course is continuously marked.
- Use the established 5.7 km / 485 m course and previous GPX as advance preparation pending the 2027 route inspection and organiser approval.

## 2027 map and photography (awaiting the organiser's files)

The route page now leads with the course map and mandatory checkpoint list ahead of the seven-stage photo guide. The current static map remains a clearly labelled reference until the new map is delivered; the interactive map shows the suggested 2026 GPX line and the checkpoints supplied by the organiser:

- CP1 Blorenge summit trig: SO 26985 11848, 51.80049, -3.06025, 558 m.
- CP2 Tram road: SO 28400 12369, 51.80536, -3.03984, 300 m.

Confirm that these coordinates and the chart agree with the final 2027 risk assessment, briefing, and marshal positions (2026 risk assessment grid references differ slightly). Confirm route permissions and any restricted line within the SSSI.

When supplied, use a high-resolution web derivative of the new map without cropping or changing its scale/legend, with a full-size viewing link and its printable PDF download (show print scale and any instructions from the map author). Retain the suggested GPX line in the interactive map for advance study, but make the new map the primary map. Document data attribution, map version, date, usage rights and source; update explicit deployment allowlists in `scripts/stage-deployment-artifacts.mjs` and route tests. Verify desktop/mobile readability, offline print, filename and licensing before publishing.

For photographs, follow [photo management](photo-management.md). Review publication consent/permission and credits, strip metadata, update existing slots in the manifest and regenerate derivative images, fallback HTML and catalogue. Priorities: home hero, 2026 community and descent images, route guide images where new photos accurately show each stage, kit swap and recce where available. No speculative photo substitutions.

## Other site-wide opportunities

- Reserve the date for the 2027 recce and litter pick; time and meeting details not confirmed.
- Review travel arrangements nearer the event: train connections, station pickup if offered, lift sharing, cycle parking and parking constraints. Publish check-in times, HQ arrangements and accessibility information once confirmed.
- Revisit environment outcomes from 2026 and planned 2027 initiatives (transport, race-number reuse, kit swap, SSSI protection); retain historical photos and wildfire context rather than presenting them as 2027 events.
- Revisit privacy notice (last updated August 2024) against the actual registration, analytics, photography, publication, retention, and deletion practices. Do not change legal claims simply to refresh the date.
- Confirm 2027 risk assessment, race licence, landowner permissions, kit/check-in arrangements, emergency procedures, retirement reporting and any restrictions before entries open. Use the current [WFRA runner guidance](https://welshfellrunnersassociation.org.uk/en/info-for-runners).
- Ensure all route safety and self-navigation guidance appears before entry, not only at the event briefing.

## Registration rollover is separate from the editorial change

The homepage and `enter.html` are static holding pages; neither consumes the old event's status API nor invites a runner to its forms or start list. Legacy 2026 URLs remain explicitly identified, including for legitimate historic runner/organiser access. The API, payment service, data, routes, scheduler, existing tokens, date-of-birth calculations and privacy boundaries are unchanged. Do not rename their 2026 records or merely replace dates in backend code.

Before September, implement and rehearse a proper 2027 event rollover with isolated event identity/data, 2027 fee/capacity/eligibility dates, waiting-list lifecycle, refunds and transfer rules, email templates, payment/webhook behaviour and start list. Archive/retain 2026 data under the approved retention policy and verify it cannot be mistaken for a new entry. Keep production admission closed until the organiser approves opening. Reconnect public controls to the correctly scoped 2027 status endpoint only after that work is complete, updating the off-season content validator and tests at that time.
