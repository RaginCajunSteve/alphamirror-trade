import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { processQueueItem } from "../scripts/keeper.mjs";

const entry = {
  id: "mq-1",
  alphaWallet: "0x" + "1".repeat(40),
  alphaTxHash: "0x" + "2".repeat(64),
  chain: "base",
  newTransfers: 1,
  status: "queued",
};
const mirror = {
  id: "mirror-1",
  alphaWallet: entry.alphaWallet,
  userAddress: "0x" + "3".repeat(40),
  status: "active",
  allowedChains: ["base"],
  perTradeCapUsd: 100,
  userRatioPct: 50,
};
const router = "0x" + "4".repeat(40);
const hash = "0x" + "5".repeat(64);

for (const [scenario, mode, expected] of [
  ["successful receipt", "live", "recorded"],
  ["receipt rejected", "live", "failed"],
  ["transaction reverted", "live", "failed"],
  ["missing public client", "live", "simulated"],
  ["paper mirror", "paper", "simulated"],
]) {
  test(scenario, async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), "keeper-test-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const queuePath = join(dataDir, "mirror-queue.json");
    await writeFile(queuePath, JSON.stringify([entry]));

    const writeContract = t.mock.fn(async () => hash);
    const waitForTransactionReceipt = t.mock.fn(async () => {
      if (scenario === "receipt rejected") throw new Error("receipt unavailable");
      return { status: scenario === "transaction reverted" ? "reverted" : "success" };
    });
    const publicClient = scenario === "missing public client" ? undefined : { waitForTransactionReceipt };
    const count = await processQueueItem(
      entry, [{ ...mirror, mode }], router, { writeContract }, publicClient, dataDir,
    );
    assert.equal(count, 1);
    const executions = JSON.parse(await readFile(join(dataDir, "mirror-executions.json"), "utf8"));
    assert.equal(executions.length, 1);
    assert.equal(executions[0].status, expected);
    assert.equal(JSON.parse(await readFile(queuePath, "utf8"))[0].status, expected);

    const calls = expected === "simulated" ? 0 : 1;
    assert.equal(executions[0].platformFeeUsd, 0);
    assert.equal(executions[0].txHash, calls ? hash : undefined);
    if (calls) assert.equal(executions[0].pnlUsd, 0);
    assert.equal(writeContract.mock.callCount(), calls);
    assert.equal(waitForTransactionReceipt.mock.callCount(), calls);
    if (calls) {
      const [request] = writeContract.mock.calls[0].arguments;
      assert.equal(request.address, router);
      assert.equal(request.functionName, "executeMirror");
      assert.deepEqual(request.args, [mirror.userAddress, entry.alphaWallet, entry.alphaTxHash]);
      assert.deepEqual(waitForTransactionReceipt.mock.calls[0].arguments, [{ hash }]);
    }
  });
}
