import type { Chain } from "@/lib/types";
import { createChunkedLogFetcher, LOG_CHUNK_SIZE as sizes } from "./shared/chunked-logs-core.mjs";

export const LOG_CHUNK_SIZE: Record<Chain, bigint> = sizes;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RpcClient = any;

type LogFilter = Parameters<RpcClient["getLogs"]>[0];
type Logs = Awaited<ReturnType<RpcClient["getLogs"]>>;
type ChunkOptions = {
  maxChunks?: number;
  onChunk?: (
    batch: Logs,
    range: { chunkStart: bigint; chunkEnd: bigint; chunks: number },
  ) => boolean | void | Promise<boolean | void>;
};

export const fetchLogsChunked: (
  client: RpcClient,
  filter: Omit<LogFilter, "fromBlock" | "toBlock">,
  fromBlock: bigint,
  toBlock: bigint,
  chainKey: Chain,
  options?: ChunkOptions,
) => Promise<Logs> = createChunkedLogFetcher({
  chunkDelay: (chain: Chain) => chain === "base" ? 60 : 30,
  warnOnError: false,
});
