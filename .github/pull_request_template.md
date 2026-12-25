## Summary
- <!-- 1–3 bullets describing what changed and why -->

## Verification Proof ("No Proof, No PR")
Every PR must include concrete verification proof before review or merge (`/workspace/team/RULES.md`):

- [ ] **Exact commands run & pass outputs:**
  - `npm run lint`
  - `npx tsc --noEmit -p .`
  - `node scripts/run-js-tests.mjs`
  - `node scripts/run-rust-tests.mjs`
  - `gitleaks` / `oxlint` / `ast-grep` / `react-doctor` (CI green link)
- [ ] **UI / API evidence** (for `alphamirror.trade` UI or route changes): screenshot, curl/HTTP response, or repro script output
- [ ] **Oracle-parity output** (for Rust ports): parity test output matching reference behavior
- [ ] **Rules check:** No `|| true` in workflow steps, no shared KV read-modify-write races, no AMM/swap code in Pro copy-trading paths
