import { readDataJson, writeDataJson } from "./data-adapter";

export interface MirrorQueueEntry {
  id: string;
  alphaWallet: string;
  chain: string;
  newTransfers: number;
  timestamp: string;
  status: "queued" | "simulated" | "recorded" | "pending_chain" | "executed" | "failed";
  txHash?: string;
  txType?: string;
  ledgerSeq?: number;
  detail?: string;
  executionMode?: "paper" | "client_sign";
}

export async function listQueue(limit = 20): Promise<MirrorQueueEntry[]> {
  const items = await readDataJson<MirrorQueueEntry[]>("mirror-queue.json", []);
  return items.slice(-limit).reverse();
}

export async function enqueueMirror(
  entry: Omit<MirrorQueueEntry, "id">,
): Promise<MirrorQueueEntry> {
  const items = await readDataJson<MirrorQueueEntry[]>("mirror-queue.json", []);
  const row: MirrorQueueEntry = {
    id: `mq-${Date.now().toString(36)}`,
    ...entry,
  };
  items.push(row);
  await writeDataJson("mirror-queue.json", items.slice(-100));
  return row;
}

export async function enqueueMirrorSignals(
  entries: Array<Omit<MirrorQueueEntry, "id">>,
): Promise<{ added: number; skipped: number; entries: MirrorQueueEntry[] }> {
  const items = await readDataJson<MirrorQueueEntry[]>("mirror-queue.json", []);
  const seenHashes = new Set(
    items
      .filter((item) => Boolean(item.txHash))
      .map((item) => `${item.chain.toLowerCase()}:${item.alphaWallet.toLowerCase()}:${item.txHash!.toLowerCase()}`),
  );

  const inserted: MirrorQueueEntry[] = [];
  let skipped = 0;

  for (const entry of entries) {
    const dedupeKey = entry.txHash
      ? `${entry.chain.toLowerCase()}:${entry.alphaWallet.toLowerCase()}:${entry.txHash.toLowerCase()}`
      : null;
    if (dedupeKey && seenHashes.has(dedupeKey)) {
      skipped += 1;
      continue;
    }
    const row: MirrorQueueEntry = {
      id: `mq-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
      ...entry,
    };
    items.push(row);
    inserted.push(row);
    if (dedupeKey) seenHashes.add(dedupeKey);
  }

  if (inserted.length > 0) {
    await writeDataJson("mirror-queue.json", items.slice(-100));
  }

  return { added: inserted.length, skipped, entries: inserted };
}

export async function listPendingQueue(): Promise<MirrorQueueEntry[]> {
  const items = await readDataJson<MirrorQueueEntry[]>("mirror-queue.json", []);
  return items.filter((e) => e.status === "queued");
}

export async function updateQueueStatus(
  id: string,
  status: MirrorQueueEntry["status"],
): Promise<void> {
  const items = await readDataJson<MirrorQueueEntry[]>("mirror-queue.json", []);
  const idx = items.findIndex((e) => e.id === id);
  if (idx < 0) return;
  items[idx] = { ...items[idx], status };
  await writeDataJson("mirror-queue.json", items);
}
