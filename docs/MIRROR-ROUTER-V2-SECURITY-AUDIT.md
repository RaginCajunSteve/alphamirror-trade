# MirrorRouterV2 security audit

Date: 23 December 2026  
Scope: `contracts/MirrorRouterV2.sol` as rebuilt for the unsigned OP Mainnet deployment, plus keeper (`workers/optimism-swap.mjs`, `workers/pipeline-cron.mjs`) and website setup (`components/MirrorConfigForm.tsx`).  
Not in scope: the currently deployed event-only Optimism router, Base `MirrorRouter.sol`, or a formal third-party audit firm review.  
Deployment: unsigned only. This review did not sign or broadcast any transaction.

A second review found that the first report accepted keeper-chosen `minAmountOut` as M-6. That issue is High: on a local OP Mainnet fork the keeper sold a user's WETH for dust USDC, and sell caps counted only the USDC received. This revision adds an on-chain price floor and keeps sells.

## Summary

The upgraded router is allowance-based and non-custodial when users approve limited amounts. Swap output is hardcoded to the user. Caps, slippage, deadline, replay, allowlists, pause, a reentrancy guard, and a reference-price floor are present.

| ID | Severity | Status | Finding |
|---|---|---|---|
| H-1 | High | Fixed | `setMirrorConfig` reset `dailySpentUsd`, so the daily cap could be refreshed by re-saving. |
| H-2 | High | Fixed | Website setup approved only USDC. Sells pull WETH. |
| H-3 | High | Fixed | Keeper-chosen `minAmountOut` only had to be above zero. Buys and sells could fill far below market. Sell caps counted USDC received, so the token amount sold was unbounded. |
| M-1 | Medium | Fixed | DEX `approve` did not clear to zero first. |
| M-2 | Medium | Fixed | No `unpauseMirror`. The only way back on was `setMirrorConfig`. |
| M-3 | Medium | Fixed | `pauseMirror` wrote into an empty config. `executeMirrorSwap` accepted zero user/alpha/hash. |
| M-4 | Medium | Fixed | Owner could allowlist a DEX with no code or an unknown kind. |
| M-5 | Medium | Fixed | Keeper could treat a reverted alpha receipt as a signal. |
| M-6 | Medium | Fixed by H-3 | Previously accepted. The price floor now bounds both buys and sells even if the keeper passes `minAmountOut = 1`. |
| M-7 | Medium | Fixed in this revision | The audited floor copy always used the lower of the two WETH TWAPs. That is conservative for buys and loose for sells. The floor now values the input token at the high price and the output token at the low price. |
| M-8 | Medium | Fixed in this revision | TWAP conversion truncated twice, which could understate the WETH price and loosen a sell floor. Conversion now uses full-precision mulDiv. |
| L-1 | Low | Accepted | `userRatioBps` is stored but sizing stays off-chain, within caps and the floor. |
| L-2 | Low | Accepted | SwapRouter02 has no DEX deadline field; the router still enforces its own 30-minute window. |
| L-3 | Low | Accepted | Tokens sent directly to the router are not rescued. |
| L-4 | Low | Accepted | USDC is valued at $1. A USDC depeg would mis-size the floor. |
| L-5 | Low | Accepted | A 30-minute TWAP resists single-block manipulation and lags fast markets. If the two reference pools disagree by more than 3%, or a feed is missing or stale, the trade reverts. |
| I-1 | Info | Noted | Owner and keeper are the same EOA in the unsigned constructor args. |
| I-2 | Info | Noted | Allowlisted tokens are trusted. Keep the default allowlist to USDC and WETH. Other tokens need an owner-registered Chainlink USD feed. |

No critical finding remains open in the reviewed code. The unsigned artifact was rebuilt from this source. The owner still has to sign the deployment.

## Price floor

Before pulling funds, the router computes a reference output:

- USDC is $1.
- WETH uses the 30-minute average tick of the OP USDC/WETH 0.05% pool `0x1fb3cf6e48F1E7B10213E7b6d87D4c073C7Fdb7b` and the 0.3% pool `0xc1738D90E2E26C35784A0d3E3d8A9f795074bcA4`. Both pools have `token0 = USDC`. A live `observe([1800, 0])` succeeded on both, and the implied prices agreed within 3%.
- Any other token needs `setPriceFeed`. Missing, stale, non-8-decimal, or incomplete Chainlink rounds revert.

`floorOut = referenceOut * (1 - slippage)`. Default slippage is 1%. The owner can set `setMaxSlippageBps` up to 5%. A user can call `setUserSlippageBps` to tighten, not loosen, that limit. After the swap, the router requires both `amountOut >= minAmountOut` and `amountOut >= floorOut`. The DEX call itself uses the stricter of those two minima.

Sells stay enabled. A sell of WETH for dust USDC fails the floor, so the USDC-denominated cap can no longer be satisfied by selling an unbounded amount of WETH for dust.

## Access control

- `executeMirrorSwap` is `onlyKeeper`.
- User functions apply only to `msg.sender`: `setMirrorConfig`, `pauseMirror`, `unpauseMirror`, `setUserSlippageBps`.
- Owner functions: `setKeeper`, `setGlobalPaused`, `setDex`, `setTokenAllowed`, `setMaxSlippageBps`, `setPriceFeed`, `transferOwnership`. Ownership transfer is two-step.
- Finding I-1: unsigned constructor sets keeper to `0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946`, the same address as the current owner.

## Allowance handling

- The router pulls exactly `amountIn` with `transferFrom`.
- DEX allowance is set to zero, then `amountIn`, then back to zero.
- Website setup approves `4 * perTradeCap` USDC and, when V2 is configured, 2 WETH. Users can revoke at any time.

## Output recipient

- Both Uniswap V3 encodings set `recipient` to `p.user`.
- The router measures the user's `tokenOut` increase and requires the router balance to be unchanged.
- Leftover `tokenIn` is refunded to the user.

## Caps

- Caps are USDC units. Buys charge `amountIn`. Sells charge USDC received.
- Same-day reconfigure preserves `dailySpentUsd`.
- With the price floor, a sell cannot pass the cap by returning dust.

## Slippage, deadline, replay, reentrancy

- Keeper `minAmountOut` must be greater than zero and can only tighten the on-chain floor.
- Deadline must be within 30 minutes.
- Replay key is `(user, alphaTxHash)`. Zero hashes are rejected. The keeper requires a successful alpha receipt.
- `executeMirrorSwap` uses a reentrancy lock. The executed flag is set before external calls.

## Allowlists, pause, ownership

- DEX must be allowlisted, have a known V3 kind, and have code.
- Tokens must be allowlisted. USDC cannot be disabled.
- User pause/unpause, global pause, and two-step ownership are implemented.

## Fee-on-transfer, malicious tokens, DEX callbacks

- Fee-on-transfer input is rejected unless the router receives exactly `amountIn`.
- Output is measured at the user, so a short receipt fails the minimum or the floor.
- Uniswap V3 callbacks go to the pool, not this router.
- A malicious allowlisted token can still lie about `balanceOf` (I-2).

## Keeper and website integration

- Until `NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2` is set, the keeper uses the event-only router.
- After V2 is configured, the keeper quotes Uniswap V3 with 1% slippage and calls `executeMirrorSwap`. The contract floor still applies if that quote is too low.
- When V2 is configured, the website asks the user to set `setUserSlippageBps` during Optimism setup. Default is 100 bps.

## Tests

- `tests/mirror-router-v2.test.mjs`: Ganache cases including a keeper `minAmountOut = 1` WETH sell for dust, which the floor rejects.
- `tests/optimism-mirror-v2.test.mjs`: config, selectors, unsigned artifact, and capability switch.

## Recommendation

The updated router is ready for the owner to review and sign. This run did not sign or broadcast it. After deployment, set the V2 address in website and keeper config. Users must call `setMirrorConfig` again and approve USDC and WETH to the new router. Keep allowances close to the intended cap.
