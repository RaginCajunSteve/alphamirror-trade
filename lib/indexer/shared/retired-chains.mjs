/** Chains removed from Alpha Mirror operations. */
export const RETIRED_CHAINS = new Set(["blast"]);

export function isRetiredChain(chain) {
  return typeof chain === "string" && RETIRED_CHAINS.has(chain.toLowerCase());
}

export function stripRetiredChains(chains = []) {
  return (Array.isArray(chains) ? chains : []).filter((chain) => !isRetiredChain(chain));
}

/** Drop Blast-only candidates and strip Blast from mixed-chain candidate rows. */
export function stripRetiredCandidate(row) {
  if (!row || typeof row !== "object") return null;
  const original = Array.isArray(row.chains) ? row.chains : [];
  const sources = Array.isArray(row.sources) ? row.sources : [row.source];
  // Unichain router counterparties are mostly pools; only keep transaction originators.
  const unichainOk = sources.includes("alchemy-router-originator") || sources.includes("mirror");
  const chains = stripRetiredChains(original).filter((c) => c !== "unichain" || unichainOk);
  if (original.length > 0 && chains.length === 0) return null;
  if (chains.length === original.length) return row;
  return { ...row, chains };
}

export function stripRetiredCandidates(rows = []) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const stripped = stripRetiredCandidate(row);
    if (stripped) out.push(stripped);
  }
  return out;
}

/** Drop Blast-only elite rows and strip Blast from mixed-chain wallets. */
export function stripRetiredWallet(wallet) {
  if (!wallet || typeof wallet !== "object" || typeof wallet.address !== "string") return null;
  const originalChains = Array.isArray(wallet.chainsActive) ? wallet.chainsActive : [];
  const chainsActive = stripRetiredChains(originalChains);
  const weights = wallet.strategy?.chainWeights;
  const retiredWeight =
    weights && typeof weights === "object"
      ? Object.entries(weights).some(([chain, weight]) => isRetiredChain(chain) && Number(weight) > 0)
      : false;
  if (chainsActive.length === 0 && (originalChains.some(isRetiredChain) || retiredWeight)) {
    return null;
  }

  let next = wallet;
  if (chainsActive.length !== originalChains.length) {
    next = { ...next, chainsActive };
  }
  if (weights && typeof weights === "object") {
    const chainWeights = { ...weights };
    let changed = false;
    for (const key of Object.keys(chainWeights)) {
      if (isRetiredChain(key)) {
        delete chainWeights[key];
        changed = true;
      }
    }
    if (changed) {
      next = {
        ...next,
        strategy: { ...next.strategy, chainWeights },
      };
    }
  }
  return next;
}

export function stripRetiredWallets(wallets = []) {
  const out = [];
  for (const wallet of Array.isArray(wallets) ? wallets : []) {
    const stripped = stripRetiredWallet(wallet);
    if (stripped) out.push(stripped);
  }
  return out;
}
