# Zentra Hub visual material adapter

Scope: Finance v0.15.0 presentation only. The release tag resolves to `a38143404242d3bd3c3dd1ed129c0654fb07a4fd`, the same commit as the public main branch when the work began. No translated/replaced copy, added functionality, data model change, new product route, or private profile is part of the mapping.

Primary reference: Zentra Hub Community release tag v0.1.0 (MIT).
- `public/hub-abstract.svg` is the original Hub backdrop extracted from `smoke.cjs`.
- Overview and other workspace tabs use the same abstract Hub backdrop. The overview retains its card glass treatment from `ledger.css`; it does not display the room photograph.
- `public/hub-finance.css` maps Hub material tokens from `glass.css` and `ledger.css` to existing Finance components.
- `public/hub-finance-visual.mjs` moves a single opacity and geometry-based visual focus layer while existing navigation and accessibility states remain authoritative.

Reference comparison: use 1440×900 at 100% / device pixel ratio 1 for equivalent navigation, card, table, button, tool tip and focus states. Inspect screenshots and the intermediate selected-pill frame round-trip. A full-window pixel diff is not meaningful when labels and components differ; compare visual properties of equivalent elements. Verify 390×844 layout and reduced-motion without hiding Finance content.

Browser coverage: from this checkout, set PLAYWRIGHT_CORE_PATH, PLAYWRIGHT_EXECUTABLE_PATH and HUB_VISUAL_ARTIFACTS to an authorized local Playwright runtime, Chromium binary and a disposable output folder, then run `node test/hub-presentation-browser.mjs`. The test creates and tears down its own SQLite profile and local server.
