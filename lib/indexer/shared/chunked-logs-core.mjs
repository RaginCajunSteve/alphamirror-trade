/** Alchemy Free tier caps eth_getLogs at 10 blocks. */
export const LOG_CHUNK_SIZE = {
  ethereum: 10n,
  base: 10n,
  arbitrum: 10n,
  polygon: 10n,
  unichain: 10n,
  linea: 10n,
  optimism: 10n,
  bsc: 10n,
  avalanche: 10n,
  scroll: 10n,
  xrpl: 0n,
  solana: 0n,
  tron: BigInt(0),
};

/** Previous public-RPC chunk sizes, used only to keep discovery/score call budgets stable. */
export const LOG_CHUNK_BUDGET_SIZE = {
  ethereum: 2_000n,
  base: 45n,
  arbitrum: 1_500n,
  polygon: 3_000n,
  unichain: 2_000n,
  linea: 2_000n,
  optimism: 2_000n,
  bsc: 3_000n,
  avalanche: 2_000n,
  scroll: 2_000n,
};

export function createChunkedLogFetcher({ chunkDelay, warnOnError }) {
  /** @param {{ maxChunks?: number, onChunk?: Function, onError?: Function }} [options] */
  return async function fetchLogsChunked(
    client,
    filter,
    fromBlock,
    toBlock,
    chainKey,
    options = {},
  ) {
    const { maxChunks, onChunk } = options;
    const chunk = LOG_CHUNK_SIZE[chainKey] ?? 1_000n;
    const logs = [];
    let chunkEnd = toBlock;
    let chunks = 0;
    let failStreak = 0;

    while (chunkEnd >= fromBlock) {
      if (maxChunks != null && chunks >= maxChunks) break;
      if (failStreak >= 6) break;

      const chunkStart = chunkEnd > chunk ? chunkEnd - chunk : fromBlock;
      let batch = [];
      try {
        batch = await client.getLogs({
          ...filter,
          fromBlock: chunkStart,
          toBlock: chunkEnd,
        });
        logs.push(...batch);
        failStreak = 0;
      } catch (err) {
        if (options.onError?.(err)) throw err;
        failStreak++;
        if (warnOnError) console.warn(`getLogs ${chainKey} ${chunkStart}-${chunkEnd}: ${err.message}`);
      }

      if (onChunk) {
        const cont = await onChunk(batch, { chunkStart, chunkEnd, chunks });
        if (cont === false) break;
      }

      if (chunkStart === fromBlock) break;
      chunkEnd = chunkStart - 1n;
      chunks++;
      await new Promise((r) => setTimeout(r, chunkDelay(chainKey)));
    }

    return logs;
  };
}
