import { createChunkedLogFetcher } from "../../lib/indexer/shared/chunked-logs-core.mjs";

export { LOG_CHUNK_SIZE, LOG_CHUNK_BUDGET_SIZE } from "../../lib/indexer/shared/chunked-logs-core.mjs";
export const fetchLogsChunked = createChunkedLogFetcher({
  chunkDelay: (chain) => chain === "base" ? 150 : 60,
  warnOnError: true,
});
