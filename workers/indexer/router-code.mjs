import { getRpcClient } from "./rpc-client.mjs";

const codeCache = new Map();

export async function routerHasCode(chain, address, env = {}) {
  const key = `${chain}:${String(address).toLowerCase()}`;
  if (codeCache.has(key)) return codeCache.get(key);
  const client = getRpcClient(chain, env);
  if (!client) {
    codeCache.set(key, false);
    return false;
  }
  try {
    env.indexerBudget?.noteCall();
    const code = await client.getBytecode({ address });
    const ok = Boolean(code && code !== "0x" && code !== "0x0");
    codeCache.set(key, ok);
    return ok;
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    console.warn(`router-code ${chain} ${String(address).slice(0, 10)}: ${err.message}`);
    codeCache.set(key, false);
    return false;
  }
}

export async function verifiedDiscoveryRouters(chain, routers, env = {}) {
  const verified = [];
  for (const router of routers ?? []) {
    if (await routerHasCode(chain, router, env)) verified.push(router);
    else console.warn(`skip no-code discovery router ${chain} ${router}`);
  }
  return verified;
}

export function clearRouterCodeCache() {
  codeCache.clear();
}
