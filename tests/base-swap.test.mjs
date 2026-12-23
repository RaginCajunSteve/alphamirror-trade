import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeEventTopics, erc20Abi, toHex } from "viem";
import { processQueueItem } from "../scripts/keeper.mjs";
import { BASE_USDC, ALLOWANCE_HOLDER, detectBaseBuyTokenFromReceipt, getBaseSwapQuote } from "../workers/base-swap.mjs";
import artifact from "../lib/contracts/mirror-router-artifact.json" with { type: "json" };

const [alpha, user, router, token] = [1, 2, 3, 4].map(n => toHex(n, { size: 20 }));
const hash = toHex(5, { size: 32 });
const alphaTxHash = toHex(6, { size: 32 });
const transfer = (address, to = alpha) => ({
  address, topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from: router, to } }),
  data: toHex(10, { size: 32 }),
});
const logs = [transfer(BASE_USDC), transfer(user, user), transfer(token)];
const quote = { minBuyAmount: "7", transaction: { to: ALLOWANCE_HOLDER, data: "0x12345678" } };

test("detect only unambiguous ERC20 inflows to alpha", () => {
  assert.equal(detectBaseBuyTokenFromReceipt({ logs }, alpha), token);
  assert.equal(detectBaseBuyTokenFromReceipt({ logs: [...logs, transfer(user)] }, alpha), null);
  assert.equal(detectBaseBuyTokenFromReceipt({ logs: logs.slice(0, 2) }, alpha), null);
});

test("reject a substituted 0x target or missing minimum", async t => {
  for (const bad of [{ ...quote, transaction: { ...quote.transaction, to: user } }, { ...quote, minBuyAmount: "0" }]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(bad));
    await assert.rejects(getBaseSwapQuote({ routerAddress: router, buyToken: token, sellAmountUsdc: 5n }), /Invalid/);
  }
});

for (const [scenario, status] of [
  ["swap", "executed"], ["revert", "failed"], ["legacy", "recorded"], ["no key", "recorded"],
]) test(scenario, async t => {
  const dir = await mkdtemp(join(tmpdir(), "base-swap-"));
  const oldKey = process.env.ZERO_EX_API_KEY;
  process.env.ZERO_EX_API_KEY = scenario === "no key" ? "" : "fixture";
  t.after(async () => {
    if (oldKey === undefined) delete process.env.ZERO_EX_API_KEY;
    else process.env.ZERO_EX_API_KEY = oldKey;
    await rm(dir, { recursive: true, force: true });
  });
  const entry = { id: "q", chain: "base", alphaWallet: alpha, alphaTxHash, newTransfers: 1 };
  const mirror = { status: "active", mode: "live", alphaWallet: alpha, userAddress: user,
    perTradeCapUsd: 10, userRatioPct: 50, allowedChains: ["base"] };
  await writeFile(join(dir, "mirror-queue.json"), JSON.stringify([entry]));
  const fetchQuote = t.mock.method(globalThis, "fetch", async () => Response.json(quote));
  const writeContract = t.mock.fn(async () => hash);
  const publicClient = {
    readContract: async () => scenario !== "legacy",
    getTransactionReceipt: async () => ({ logs }),
    waitForTransactionReceipt: async () => ({
      status: scenario === "revert" ? "reverted" : "success",
      logs: [{
        address: router,
        topics: encodeEventTopics({ abi: artifact.abi, eventName: "MirrorSwapExecuted", args: { user, alpha, alphaTxHash } }),
        data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }, { type: "uint256" }], [token, 5000000n, 9n]),
      }],
    }),
  };
  await processQueueItem(entry, [mirror], router, { writeContract }, publicClient, dir);
  const read = async name => JSON.parse(await readFile(join(dir, name), "utf8"))[0];
  const exec = await read("mirror-executions.json");
  assert.equal(exec.status, status);
  assert.equal((await read("mirror-queue.json")).status, status);
  assert.equal(exec.txHash, hash);
  assert.equal(exec.buyAmount, status === "executed" ? "9" : undefined);
  assert.equal(writeContract.mock.callCount(), 1);
  const [call] = writeContract.mock.calls[0].arguments;
  if (status === "recorded") {
    assert.equal(call.functionName, "executeMirror");
    assert.equal(fetchQuote.mock.callCount(), 0);
    return;
  }
  assert.equal(call.functionName, "executeMirrorSwap");
  assert.deepEqual(call.args, [user, alpha, alphaTxHash, token, 5000000n, 7n, ALLOWANCE_HOLDER, "0x12345678"]);
  const [url, options] = fetchQuote.mock.calls[0].arguments;
  assert.equal(url.split("?")[0], "https://api.0x.org/swap/allowance-holder/quote");
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
    chainId: "8453", taker: router, sellToken: BASE_USDC, buyToken: token, sellAmount: "5000000",
  });
  assert.deepEqual(options.headers, { "0x-version": "v2", "0x-api-key": "fixture" });
});
