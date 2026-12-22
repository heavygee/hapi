/**
 * heavygee/hapi#403 — manifest discrimination marker for the
 * `driver/403-fork-tool-gates` soup layer. Not application code; nothing
 * imports this file.
 *
 * `config/driver-manifest.yaml`'s entry for this layer names
 * `FORK_TOOL_GATES_LAYER_SENTINEL` as its `sentinel`. The check that reads
 * that field asks one question: does this exact identifier exist on the
 * composed soup tip? It must be false on `origin/main` (this file does not
 * exist there) and true once this layer is composed in — so a remat that
 * silently drops the layer, or a stale re-thin that lost this commit, shows
 * up as a missing sentinel instead of a clean report. See
 * docs/tooling/driver-soup.md and `scripts/tooling/hapi-sentinel-check`.
 *
 * The real gate logic for #403 (enabledTools allow-list parity +
 * PEER_TOOL_NAMES kill-switch coverage for link_issue, ack_blocked,
 * search_content, ferry_list/export/import, set_voice_mode — see the #403
 * tracking issue for the measured matrix) belongs in peerTools.ts and its
 * MCP registration call sites, authored by whoever owns that upstream
 * shape. This file exists only so the layer has something to discriminate
 * on before that content lands — do not fold gate logic into this file,
 * and do not delete this export once real content exists elsewhere in the
 * layer; the manifest entry depends on it remaining present.
 */
export const FORK_TOOL_GATES_LAYER_SENTINEL = true;
