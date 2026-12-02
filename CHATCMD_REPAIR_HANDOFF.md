# ChatCMD repair handoff

**Status:** implementation landed and focused validation passed (50/50 tests; `git diff --check` clean). Live browser verification remains pending, so the end-to-end repair is not yet complete.

## Root causes and evidence

- **Composer picker launch failed before the browser work began.** The browser child failed three times without a `started_at` value or MCP events and reported the tools unavailable. The source message was sent as plain `@Codex`, so it did not exercise the intended native app selection path.
- **Exact target confirmed by user:** Codex Native2.
- **Prior live DOM evidence:** app picker trigger was `button[data-plugin-impression-id]`; a selected app appeared as `span[app-mention-display-name][app-mention-path]`. These are observations from the prior live DOM, not proof the current code handles this path.
- **Rust build-script blocker:** Code Integrity blocked Cargo from loading the generated proc-macro2 build script under the isolated target directory. Read-only query of `Microsoft-Windows-CodeIntegrity/Operational` returned Event IDs 3077 and 3033 at 2026-12-02 14:45:56 (+03). Both identify `cargo.exe` loading `target\codex-sync-repair\debug\build\proc-macro2\6eb6b35d4508761c\out\build_script_build.exe`; 3077 says it failed enterprise signing level requirements or violated policy, Policy ID `0283ac0f-fff1-49ae-ada1-8a933130cad6`. No policy changes were made. Verify in Event Viewer → Applications and Services Logs → Microsoft → Windows → CodeIntegrity → Operational.

## Modified files and current state

The shared worktree was already dirty across 46 tracked files plus untracked `web/src/i18n/` before this handoff was added. `git diff --stat` reported 554 insertions and 1,307 deletions across 46 tracked files. The changes span ChatGPT extension code/tests, Rust APIs/runtime, and web localization/task output. Preserve them; inspect `git status --short` and `git diff --stat` before any cleanup. Prior busy-fix changes are part of this dirty work and must remain intact.

The picker implementation updates `chatgpt-extension/content-chatgpt.js` and `chatgpt-extension/content-chatgpt-compose.js`; focused regression coverage was added in `chatgpt-extension/content-chatgpt-compose.test.cjs`. It uses the existing marker and checks an exact menu match and inserted app chip before sending. Regression cases cover exact option/chip/text, missing or similar/duplicate options, and missing chip blocking send. The pre-existing busy-fix and broad unrelated dirty files remain in the same worktree; do not revert them.

A previous run reported **236 JavaScript tests passing** before this picker change. After the change, the focused command passed **50/50** and `git diff --check` passed. No browser probe has been run for this handoff. The Code Integrity query was read-only.

## Remaining blockers

1. Focused post-change validation passed; reload the unpacked extension and complete the manual no-send check below.
2. Native2 selection has not yet been verified end to end in a live browser.
3. The isolated Rust build is blocked by the local Windows Code Integrity policy. The matching event evidence is documented above; policy state is outside this repair and unchanged.

## Next implementation steps

1. Review the picker diff and focused test output; ensure the existing busy fix remains.
2. In a dedicated browser profile, open a **new ChatGPT chat** and type `@Codex Native2` as a separate action. Click the exact Codex Native2 app result and confirm a selected app pill appears in the composer, rather than plain typed text. This is a **manual no-send check**; do not submit or run a probe yet.
3. After that no-send check passes, any later authorized probe should verify actual routing and ordinary composition, then record visible evidence. Do not claim the earlier 236-test result validates new picker code.
4. If Rust validation is required, use a permitted build target/configuration or have the device administrator review the Code Integrity events. Do not weaken or alter policy as part of this handoff.

## Validation commands

Run from `D:\Depolama\ChatCMD`:

```powershell
rtk git status --short
rtk git diff --check
rtk git diff --stat
rtk node --test chatgpt-extension/content-chatgpt-compose.test.cjs chatgpt-extension/content-chatgpt.test.cjs
```

For the app selection issue, load the unpacked extension in a dedicated browser profile and manually complete the no-send check above. Do not use a fake DOM-only result as E2E evidence.

## End-to-end acceptance criteria

- Open the composer app picker using the current live UI.
- Select **Codex Native2** (not a typed `@Codex` string).
- Confirm the composer contains the app mention element with its display name and path, or capture the current equivalent DOM evidence if the UI changed.
- Only after the no-send check and authorization for the later probe, submit a short, harmless prompt and observe it routed to Codex Native2; capture visible UI evidence of the selected destination and resulting response.
- Confirm ordinary prompt composition without selecting an app still works.
- Record browser/app version, test date, exact result, and any selector changes. Mark complete only after all criteria pass.

## Validation result

- `rtk node --test chatgpt-extension/content-chatgpt-compose.test.cjs chatgpt-extension/content-chatgpt.test.cjs` — **passed, 50/50** (2026-12-02; worker-reported result).
- `rtk git diff --check` — **passed** (2026-12-02; worker-reported result).
- Live browser check — **pending**. Reload the unpacked extension first. The automated picker path has not been exercised in a live DOM; visually confirming the selected app pill without sending is the required next check.

