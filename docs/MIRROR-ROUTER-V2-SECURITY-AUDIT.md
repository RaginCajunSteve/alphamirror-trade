# MirrorRouterV2 security audit

Date: 23 December 2026  
Scope: `contracts/MirrorRouterV2.sol` as rebuilt for the unsigned OP Mainnet deployment, plus keeper (`workers/optimism-swap.mjs`, `workers/pipeline-cron.mjs`) and website setup (`components/MirrorConfigForm.tsx`).  
Not in scope: the currently deployed event-only Optimism router, Base `MirrorRouter.sol`, or a formal third-party audit firm review.  
Deployment: unsigned only. This review did not sign or broadcast any transaction.

## Summary

The upgraded router is allowance-based and non-custodial when users approve limited amounts. Swap output is hardcoded to the user. Caps, slippage, deadline, replay, allowlists, pause, and a reentrancy guard are present.

The review found real issues and fixed them in this pull request before regenerating the unsigned deployment artifact:

| ID | Severity | Status | Finding |
|---|---|---|---|
| H-1 | High | Fixed | `setMirrorConfig` reset `dailySpentUsd`, so a user (or a compromised session) could refresh the daily cap at will. |
| H-2 | High | Fixed | Website setup approved only USDC. MirrorRouterV2 sells pull WETH, so sells would fail or tempt an unlimited later approval. |
| M-1 | Medium | Fixed | DEX `approve` did not clear to zero first. Some ERC-20s reject a non-zero to non-zero change. |
| M-2 | Medium | Fixed | No `unpauseMirror`. The only way back on was `setMirrorConfig`, which previously also reset daily spend. |
| M-3 | Medium | Fixed | `pauseMirror` wrote into an empty config. `executeMirrorSwap` accepted zero user/alpha/hash. |
| M-4 | Medium | Fixed | Owner could allowlist a DEX with no code or an unknown kind. Constructor/runtime now require code and a known V3 kind. |
| M-5 | Medium | Fixed | Keeper could treat a reverted alpha receipt as a signal. It now requires `status === success`. |
| M-6 | Medium | Accepted | A compromised keeper can spend any user allowance up to on-chain caps, with `minAmountOut` of 1. Users must keep allowances small. |
| L-1 | Low | Accepted | Caps and `userRatioBps` trust the keeper for trade sizing. On-chain checks still bound USDC notional. |
| L-2 | Low | Accepted | SwapRouter02 path does not pass the deadline into the DEX; the router still enforces its own 30-minute window. |
| L-3 | Low | Accepted | Tokens sent directly to the router are not rescued. Accidental balances are outside the swap accounting. |
| I-1 | Info | Noted | Owner and keeper are the same EOA in the unsigned constructor args. A compromised owner key is a full admin compromise. |
| I-2 | Info | Noted | Allowlisted tokens are trusted. A malicious token with lying `balanceOf` can break accounting. Keep the allowlist to USDC and WETH. |

No critical finding remains open in the reviewed code. Residual risk is keeper/owner key custody and user allowance size.

## Access control

- `executeMirrorSwap` is `onlyKeeper`. Local tests confirm a stranger cannot execute.
- User functions `setMirrorConfig`, `pauseMirror`, and `unpauseMirror` apply only to `msg.sender`.
- Owner functions: `setKeeper`, `setGlobalPaused`, `setDex`, `setTokenAllowed`, `transferOwnership`. Ownership transfer is two-step (`acceptOwnership`).
- `setKeeper` rejects the zero address.
- Finding I-1: unsigned constructor sets keeper to `0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946`, the same address as the current owner. Prefer a distinct keeper and a multisig owner before mainnet use.

## Allowance handling

- The router pulls exactly `amountIn` with `transferFrom` from the user. It never takes custody beyond that pull.
- After the swap it sets the DEX allowance back to zero.
- Fix M-1: it now approves zero, then `amountIn`.
- Users can stop pulls by revoking the allowance. Website setup currently approves `4 * perTradeCap` USDC, plus 2 WETH when V2 is configured (fix H-2).
- Residual M-6: any outstanding allowance is spendable by the keeper, bounded by caps and `minAmountOut`.

## Output recipient

- Both Uniswap V3 encodings set `recipient` to `p.user`.
- The router then measures the user's `tokenOut` balance increase and requires it to be at least `minAmountOut`.
- It also requires the router's `tokenOut` balance to be unchanged, so output cannot remain on the router.
- Leftover `tokenIn` is refunded to the user.

## Caps

- Caps are USDC units (1e6).
- Buys charge `amountIn` before the swap. Sells charge USDC actually received.
- Daily spend resets on a new UTC day.
- Fix H-1: reconfigure preserves same-day `dailySpentUsd`.
- `userRatioBps` is stored and range-checked but not applied on-chain. The keeper sizes trades off-chain (L-1).

## Slippage

- `minAmountOut` must be greater than zero.
- The same minimum is passed to the DEX and checked again against the user's balance delta.
- The keeper quotes Uniswap V3 QuoterV2 and applies 1% slippage. A compromised keeper can still pass `minAmountOut = 1` (M-6).

## Deadline

- Deadline must be `>= block.timestamp` and `<= block.timestamp + 30 minutes`.
- SwapRouter (`0xE592…`) receives that deadline. SwapRouter02 (`0x68b3…Fc45`) has no deadline field; the router window still applies (L-2).
- Keeper uses now + 10 minutes.

## Replay

- `executed[user][alphaTxHash]` is set before external calls and rolls back if the transaction reverts.
- Fix M-3: zero hashes are rejected.
- Keeper V2 path requires a real alpha transaction hash and a successful receipt (M-5). The event-only fallback still uses `executeMirror` and does not move funds.

## Reentrancy

- `executeMirrorSwap` uses a reentrancy lock.
- The executed flag and buy-side cap charge happen before token/DEX calls.
- Local tests cover pause, replay, caps, and slippage. A callback-token allowlist case is included as a setup step; keep the allowlist to USDC and WETH (I-2).
- Uniswap V3 callbacks go to the pool, not this router. The router is the SwapRouter caller.

## Allowlists

- DEX must be allowlisted, have a known V3 kind, and have code (fix M-4).
- Tokens must be allowlisted. USDC is always allowed and cannot be disabled.
- Unsigned constructor allowlists OP SwapRouter02, SwapRouter `0xE592…`, and WETH.
- Owner can add tokens or DEXes later. That is an owner trust assumption.

## Pause and ownership

- Global pause blocks keeper executions only.
- User pause blocks that user's mirror. `unpauseMirror` restores it without resetting caps (fix M-2).
- Two-step ownership transfer is implemented. `transferOwnership(address(0))` can brick acceptance until the owner sets a new pending owner.

## Fee-on-transfer and malicious tokens

- Input fee-on-transfer is rejected unless the router receives exactly `amountIn`.
- Output is measured at the user, so a fee-on-transfer output fails `minAmountOut` if the user receives too little.
- USDC and WETH on OP Mainnet are not fee-on-transfer tokens.
- A malicious allowlisted token can lie about balances (I-2). Do not allowlist untrusted tokens.

## DEX callbacks

- The router calls `exactInputSingle` on an allowlisted Uniswap V3 router. It does not implement a swap callback.
- The DEX pulls `tokenIn` from the MirrorRouter using the temporary allowance.
- If the DEX call fails, the router bubbles the revert. If it succeeds without paying the user, the balance check reverts the whole transaction, including the pull.

## Keeper and website integration

- Until `NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2` is set to a deployed address, the keeper calls `executeMirror` on the event-only router and the website describes that router as signal-only.
- After V2 is configured, the keeper checks code, loads the alpha receipt, accepts only USDC/WETH sides, quotes V3, and calls `executeMirrorSwap` with typed fields. It cannot pass arbitrary DEX calldata.
- Website `setMirrorConfig` uses the shared selector. V2 setup now also asks for a bounded WETH approval.
- Client-signed Optimism swaps are a separate user-signed Uniswap V3 path and do not use MirrorRouter allowances.

## Fixes applied in this PR

1. Preserve same-day daily spend across `setMirrorConfig`.
2. Add `unpauseMirror` and require an existing config for pause/unpause.
3. Reject zero user, alpha, and alpha hash.
4. Zero-then-set DEX approvals.
5. Require allowlisted DEXes to have code and a known kind.
6. Website WETH approval for V2 sells.
7. Keeper rejects reverted alpha receipts.
8. Recompiled bytecode and regenerated `contracts/deploy/unsigned-deploy-tx.json`.

## Tests

- `tests/mirror-router-v2.test.mjs`: local Ganache cases for owner/keeper access, pause/unpause, buy output to user, empty router balances, replay, per-trade cap, daily cap, same-day reconfigure, slippage, zero minOut, global pause, expired deadline, and non-allowlisted DEX.
- `tests/optimism-mirror-v2.test.mjs`: config, selector, unsigned artifact, and capability switch.

## Recommendation

Do not deploy until the owner reviews this report. After deployment, set the V2 address in website and keeper config, then have users re-run `setMirrorConfig` and token approvals on the new router. Keep allowances close to the intended cap.
