# Vendored hapi-inline operator dock

Pinned tag: **v0.25.0**  
Source: https://github.com/heavygee/hapi-inline/releases/tag/v0.25.0

Files here (`operator-dock.js`, `operator-dock.css`, `vendor/html2canvas.min.js`) are a byte copy of that release. Do not edit them in this repo.

SHA-1 (v0.25.0):

- `operator-dock.js` — `ad9467a0caf653d4b6124d43da02c888d9507fcf`
- `operator-dock.css` — `5d9816769be66c8c54f3b9d235e5b63535a15511`
- `vendor/html2canvas.min.js` — `00dac05dbfa83704e76c420a6ab3fbcc7ada6303` (html2canvas-pro 2.3.5; same path)

Host wiring (not this folder):

- `hapi-boot.js` — HAPI web init. Do **not** bake `hubBase` into remats — env/settings only.
- `hub/src/web/hapi-inline/` — `PINNED_TAG` must match this README. Public config keeps explicit `sttUrl: '/api/stt'` and `privilege: 'execute'`.
- v0.25.0 — STT state legend on hub-served operator dock. Keeps #576/#575/#567/#570/#557/#558.

Re-vendor: copy `web/` from the next release-please tag. Drop any local dock fork.

Tracker: https://github.com/heavygee/hapi/issues/120
