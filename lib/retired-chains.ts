import type { Chain, EliteWallet } from "./types";

/** Chains removed from Alpha Mirror operations. Leftover stored rows are dropped on read. */
export const RETIRED_CHAINS = ["blast"] as const;

export function isRetiredChain(chain: string | null | undefined): boolean {
  if (!chain) return false;
  return (RETIRED_CHAINS as readonly string[]).includes(chain.toLowerCase());
}

export function withoutRetiredChainKeys<T extends Record<string, unknown>>(
  record: T | null | undefined,
): T | undefined {
  if (!record) return undefined;
  const next = { ...record };
  let changed = false;
  for (const key of Object.keys(next)) {
    if (isRetiredChain(key)) {
      delete next[key];
      changed = true;
    }
  }
  return changed ? next : record;
}

/**
 * Drops Blast-only wallets and strips Blast from mixed-chain rows so leftover
 * KV / seed data cannot reappear on the leaderboard, wallet, or copy pages.
 */
export function stripRetiredChainsFromWallet<T extends EliteWallet>(wallet: T): T | null {
  if (!wallet || typeof wallet.address !== "string") return null;
  const originalChains = Array.isArray(wallet.chainsActive) ? wallet.chainsActive : [];
  const chainsActive = originalChains.filter((chain) => !isRetiredChain(chain)) as Chain[];
  const weights = wallet.strategy?.chainWeights as Record<string, number> | undefined;
  const retiredWeight = weights
    ? Object.entries(weights).some(([chain, weight]) => isRetiredChain(chain) && Number(weight) > 0)
    : false;

  if (chainsActive.length === 0 && (originalChains.some(isRetiredChain) || retiredWeight)) {
    return null;
  }

  let next: T = wallet;
  if (chainsActive.length !== originalChains.length) {
    next = { ...next, chainsActive };
  }

  if (weights) {
    const chainWeights = withoutRetiredChainKeys(weights);
    if (chainWeights && chainWeights !== weights) {
      next = {
        ...next,
        strategy: {
          ...next.strategy,
          chainWeights: chainWeights as T["strategy"]["chainWeights"],
        },
      };
    }
  }

  return next;
}

export function stripRetiredChainsFromWallets<T extends EliteWallet>(wallets: T[]): T[] {
  const out: T[] = [];
  for (const wallet of wallets) {
    const stripped = stripRetiredChainsFromWallet(wallet);
    if (stripped) out.push(stripped);
  }
  return out;
}
