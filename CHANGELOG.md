# Changelog

## 1.8.0 (2026-12-18)

### Added

- **Tool-name suggestions for `plannerExtraTools` (`refs #39`)**: the Loop settings input now offers candidates from the host tool registry (`POST /api/dsh-orchestrator/tool-catalog`) with exact / prefix / substring / subsequence matching, a single "did you mean" hint for typos, a "used recently" marker (called in a currently open session), built-in / high-risk / added badges, keyboard navigation (↑/↓/Enter/Escape) and ARIA combobox/listbox semantics. When the live list is unavailable (PTC registry, empty list, registry or composition error) the RPC degrades to the built-in allowlist plus denied list and the UI shows a caption; free-text entry keeps working in every state.

### Fixed

- The `plannerExtraTools` hint and placeholder no longer use the nonexistent `webfetch` as an example; examples now use real host tool names (the host's web fetch tool is `web_fetch`, which is already built in).

## 1.7.0 (2026-12-18)

### Added

- **Configurable planner extra tools (`plannerExtraTools`, closes #39)**: an exact-name allowlist that extends the planner's built-in read-only tools without changing the system prompt bytes (the active list is announced via an `<orchestrator-state>` notice, preserving prompt cache; changes take effect live without restart). Built-in allowlist and per-call guards take precedence and cannot be bypassed. Supports per-workspace overrides with replace semantics and explicit `[]` clearing, a dedicated section in the Loop settings tab with a non-blocking warning for high-risk tools, bilingual dictionaries, config snapshots (legacy snapshots without the key leave it unwritten, so the current configured value — the default `[]` when unconfigured — stays in effect), and round-trip persistence.

## 1.6.1 (2026-12-16)

### Changed

- **0.3.0-rc.2 wave (host adaptation)**: devDependencies exact pins `@deepseek-ai/dsh-*` `0.3.0-rc.1` → `0.3.0-rc.2` (9 entries); peer ranges unchanged; CI/release host pin moved to `0.3.0-rc.2` with a fail-closed `HOST_VERSION_ASSERT`/`CLOSURE_ASSERT` immediately after linking, before build/check/test; `pnpm-lock.yaml` regenerated for the rc.2 closure. No runtime/code changes in this adaptation.
- Carries the `1.6.0` runtime feature already published from PR #37: **client card reply display aligned with tui-pi rules** (every reply renders; earlier replies one-line previews, sealed card's last reply auto-expands as full Markdown; executor internal report starts expanded; direct done close keeps replies on the planner card; empty final summary backfilled from last reply with `dropLast` on the sealed planner card), plus the review follow-ups in `fe1098c` (dead replies-fold locale keys CSS removed, protocol premise documented, test hardening).

## 1.6.0 (2026-12-15)

### Added

- `feat(client): align card reply display with tui-pi rules` (PR #37, merged as `ae95105d`; published as npm 1.6.0 by tag workflow stamp before this changelog file existed). See 1.6.1 entry above for the feature set.
