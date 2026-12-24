import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  BLOCK_TS_TTL_SEC,
  KV_BULK_GET_MAX_KEYS,
  KV_BULK_PUT_MAX_KEYS,
  TEMP_DIR_PREFIX,
  TRANSFER_CURSOR_TTL_SEC,
  chunkBulkPutEntries,
  collectPushEntries,
  parseBulkGetValues,
  pullCaches,
  pushCaches,
} from "../scripts/alchemy-cache-kv-sync.mjs";

function tempCacheDir() {
  return mkdtempSync(path.join(tmpdir(), "alchemy-cache-test-"));
}

function leftoverTempDirs() {
  return readdirSync(tmpdir()).filter((name) => name.startsWith(TEMP_DIR_PREFIX));
}

function bulkFileFromArgs(args) {
  const idx = args.findIndex((arg) => arg === "put" || arg === "get");
  return args[idx + 1];
}

test("collectPushEntries builds bulk JSON with string values and expiration_ttl", () => {
  const dir = tempCacheDir();
  try {
    writeFileSync(path.join(dir, "block-ts:v1:optimism:0x10"), "2026-12-24T00:00:00.000Z");
    writeFileSync(path.join(dir, "alchemy-xfer-cursor:v1:optimism:0xabc"), JSON.stringify({ v: 1, rows: [] }));
    writeFileSync(path.join(dir, "leaderboard-meta.json"), "{}");
    writeFileSync(path.join(dir, "block-ts:v1:empty"), "");
    const entries = collectPushEntries(dir).sort((a, b) => a.key.localeCompare(b.key));
    assert.deepEqual(entries, [
      {
        key: "alchemy-xfer-cursor:v1:optimism:0xabc",
        value: JSON.stringify({ v: 1, rows: [] }),
        expiration_ttl: TRANSFER_CURSOR_TTL_SEC,
      },
      {
        key: "block-ts:v1:optimism:0x10",
        value: "2026-12-24T00:00:00.000Z",
        expiration_ttl: BLOCK_TS_TTL_SEC,
      },
    ]);
    assert.equal(typeof entries[0].value, "string");
    assert.equal(TRANSFER_CURSOR_TTL_SEC, 30 * 24 * 3600);
    assert.equal(BLOCK_TS_TTL_SEC, 180 * 24 * 3600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chunkBulkPutEntries splits when key count exceeds the batch size", () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    key: `block-ts:v1:optimism:0x${i}`,
    value: `ts-${i}`,
    expiration_ttl: BLOCK_TS_TTL_SEC,
  }));
  const chunks = chunkBulkPutEntries(entries, 2);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [2, 2, 1]);
  assert.equal(KV_BULK_PUT_MAX_KEYS, 10_000);
  assert.equal(KV_BULK_GET_MAX_KEYS, 100);
});

test("pushCaches writes chunked wrangler kv bulk put payloads", () => {
  const dir = tempCacheDir();
  const payloads = [];
  const calls = [];
  try {
    for (let i = 0; i < 5; i++) {
      writeFileSync(path.join(dir, `block-ts:v1:optimism:0x${i}`), `2026-01-0${i + 1}T00:00:00.000Z`);
    }
    const pushed = pushCaches(dir, (args) => {
      calls.push(args);
      payloads.push(JSON.parse(readFileSync(bulkFileFromArgs(args), "utf8")));
      return { status: 0, stdout: "Success!\n" };
    }, () => {}, Date.now(), { maxKeysPerBatch: 2 });
    assert.equal(pushed, 5);
    assert.equal(calls.length, 3);
    for (const args of calls) {
      assert.deepEqual(args.slice(0, 3), ["kv", "bulk", "put"]);
      assert.ok(args.includes("--remote"));
      assert.ok(args.some((arg) => arg.startsWith("--namespace-id=")));
    }
    assert.deepEqual(payloads.map((rows) => rows.length), [2, 2, 1]);
    const flat = payloads.flat();
    assert.equal(flat.length, 5);
    for (const row of flat) {
      assert.equal(typeof row.key, "string");
      assert.equal(typeof row.value, "string");
      assert.equal(row.expiration_ttl, BLOCK_TS_TTL_SEC);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pushCaches skips wrangler when the cache directory has no keys", () => {
  const missing = path.join(tmpdir(), `alchemy-cache-missing-${Date.now()}`);
  let spawned = 0;
  assert.equal(pushCaches(missing, () => {
    spawned++;
    return { status: 0, stdout: "" };
  }), 0);
  assert.equal(spawned, 0);

  const empty = tempCacheDir();
  try {
    writeFileSync(path.join(empty, "leaderboard-meta.json"), "{}");
    mkdirSync(path.join(empty, "nested"));
    assert.equal(pushCaches(empty, () => {
      spawned++;
      return { status: 0, stdout: "" };
    }), 0);
    assert.equal(spawned, 0);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("pushCaches removes temporary JSON batch files even when wrangler throws", () => {
  const dir = tempCacheDir();
  const before = new Set(leftoverTempDirs());
  try {
    writeFileSync(path.join(dir, "block-ts:v1:optimism:0x1"), "2026-12-24T00:00:00.000Z");
    const logs = [];
    const pushed = pushCaches(dir, () => {
      throw new Error("wrangler exploded");
    }, (msg) => logs.push(msg));
    assert.equal(pushed, 0);
    assert.ok(logs.some((line) => line.includes("wrangler exploded")));
    const after = leftoverTempDirs().filter((name) => !before.has(name));
    assert.deepEqual(after, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pushCaches skips files older than the pull marker", () => {
  const dir = tempCacheDir();
  try {
    const stale = path.join(dir, "block-ts:v1:optimism:0x1");
    writeFileSync(stale, "2026-01-01T00:00:00.000Z");
    const past = new Date(Date.now() - 60_000);
    utimesSync(stale, past, past);
    writeFileSync(path.join(dir, ".alchemy-cache-pull-marker"), String(Date.now()));
    writeFileSync(path.join(dir, "block-ts:v1:optimism:0x2"), "2026-12-24T00:00:00.000Z");
    const entries = collectPushEntries(dir);
    assert.deepEqual(entries.map((row) => row.key), ["block-ts:v1:optimism:0x2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pullCaches uses wrangler kv bulk get in batches of at most 100 keys", () => {
  const dir = tempCacheDir();
  const names = Array.from({ length: 3 }, (_, i) => `block-ts:v1:optimism:0x${i}`);
  const getCalls = [];
  try {
    const pulled = pullCaches(dir, (args) => {
      if (args[1] === "key" && args[2] === "list") {
        const prefix = args.find((arg) => arg.startsWith("--prefix="))?.slice("--prefix=".length);
        const rows = prefix === "block-ts:v1:" ? names.map((name) => ({ name })) : [];
        return { status: 0, stdout: JSON.stringify(rows) };
      }
      if (args[1] === "bulk" && args[2] === "get") {
        const keys = JSON.parse(readFileSync(bulkFileFromArgs(args), "utf8"));
        getCalls.push(keys);
        const values = Object.fromEntries(keys.map((key) => [key, `value-for-${key}`]));
        return { status: 0, stdout: JSON.stringify(values, null, 2) };
      }
      throw new Error(`unexpected wrangler args: ${args.join(" ")}`);
    }, () => {}, { maxKeysPerBatch: 2 });
    assert.equal(pulled, 3);
    assert.deepEqual(getCalls.map((keys) => keys.length), [2, 1]);
    for (const name of names) {
      assert.equal(readFileSync(path.join(dir, name), "utf8"), `value-for-${name}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseBulkGetValues accepts string maps and metadata wrappers", () => {
  assert.deepEqual(parseBulkGetValues('{"a":"one","b":null}'), { a: "one" });
  assert.deepEqual(parseBulkGetValues('note\n{"a":{"value":"one","metadata":{}}}'), { a: "one" });
});
