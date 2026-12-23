import { createPublicClient, fallback, http } from "viem";
import { alchemyRpcUrl, isDeadRpcUrl, noteAlchemyHttpStatus, uniqueRpcUrls } from "./rpc-endpoints.mjs";
import {
  arbitrum,
  avalanche,
  base,
  bsc,
  linea,
  mainnet,
  optimism,
  polygon,
  scroll,
  unichain,
} from "viem/chains";

const VIEM_CHAINS = {
  ethereum: mainnet,
  base,
  arbitrum,
  polygon,
  unichain,
  linea,
  optimism,
  bsc,
  avalanche,
  scroll,
};

/** Public endpoints that rate-limit or reject eth_getLogs — use as last resort only. */
export const DEPRIORITIZED_HOSTS = [
  "1rpc.io",
  "llamarpc.com",
  "publicnode.com",
  "blastapi.io",
  "meowrpc.com",
];

export function createRpcClientFactory({
  defaultRpc,
  deprioritizedHosts,
  defaultTimeoutMs,
  cacheKeyIncludesTimeout,
  fallbackOverrideNull,
}) {
  const clientCache = new Map();

  function isDeprioritized(url) {
    return deprioritizedHosts.some((host) => url.includes(host));
  }

  function rpcUrlsFor(chainKey, env = {}) {
    const envKey = `RPC_URL_${chainKey.toUpperCase()}`;
    const override = env[envKey] ?? (chainKey === "base" ? env.RPC_URL : (fallbackOverrideNull ? null : undefined));
    const defaults = (defaultRpc[chainKey] ?? []).filter((url) => !isDeadRpcUrl(url));
    const alchemy = alchemyRpcUrl(chainKey, env);
    const urls = [];
    if (alchemy) urls.push(alchemy);

    const usableOverride = override && !isDeadRpcUrl(override) ? override : null;
    if (usableOverride && !alchemy) {
      if (isDeprioritized(usableOverride)) {
        urls.push(...defaults.filter((u) => u !== usableOverride), usableOverride);
      } else {
        urls.push(usableOverride, ...defaults.filter((u) => u !== usableOverride));
      }
    } else {
      urls.push(...defaults);
      if (usableOverride) urls.push(usableOverride);
    }
    return uniqueRpcUrls(urls);
  }

  function getRpcClient(chainKey, env = {}, timeoutMs = defaultTimeoutMs) {
    const urls = rpcUrlsFor(chainKey, env);
    const cacheKey = `${chainKey}:${urls.join(",")}${cacheKeyIncludesTimeout ? `:${timeoutMs}` : ""}`;
    if (clientCache.has(cacheKey)) return clientCache.get(cacheKey);

    const chain = VIEM_CHAINS[chainKey];
    if (!chain) return null;

    const client = createPublicClient({
      chain,
      transport: fallback(
        urls.map((url) =>
          http(url, {
            timeout: timeoutMs,
            retryCount: 1,
            onFetchResponse(response) {
              noteAlchemyHttpStatus(chainKey, url, response.status);
              if (response.status === 403 && url.includes(".g.alchemy.com/")) {
                clientCache.delete(cacheKey);
              }
            },
          }),
        ),
      ),
    });
    clientCache.set(cacheKey, client);
    return client;
  }

  function clearRpcClientCache() {
    clientCache.clear();
  }

  return { rpcUrlsFor, getRpcClient, clearRpcClientCache };
}
