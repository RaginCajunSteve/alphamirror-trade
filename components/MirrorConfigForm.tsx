"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ConnectSolana, WalletGate } from "@/components/WalletGate";
import { EvmWalletPicker } from "@/components/WalletConnectButton";
import { useWalletAddress, walletFetch } from "@/lib/wallet-auth-client";
import {
  useAccount,
  useConnectorClient,
  useSwitchChain,
  useWriteContract,
  usePublicClient,
} from "wagmi";
import { getAddress, parseUnits } from "viem";
import { plans } from "@/lib/pricing";
import type { Chain, MirrorMode, PlanId, Subscription } from "@/lib/types";
import { chainLabels } from "@/lib/seed-data";
import { WATCH_CHAINS } from "@/lib/network-config";
import {
  defaultLiveMirrorChainKeys,
  erc20ApproveAbi,
  getMirrorRouterAddressForChain,
  liveExecutionChainsWithRouter,
  liveExecutionSummary,
  mirrorRouterAbi,
  mirrorRouterV2Abi,
  getMirrorRouterCapability,
} from "@/lib/contracts/mirror-router";

function liveMirrorSetupCopy(): string {
  const op = getMirrorRouterCapability("optimism");
  const baseV2 = getMirrorRouterCapability("base") === "base-swap";
  const arbV2 = getMirrorRouterCapability("arbitrum") === "swap-v2";
  if (op === "swap-v2" && baseV2 && arbV2) {
    return "On Optimism, Base, and Arbitrum, MirrorRouterV2 can pull the approved token via allowance and swap through allowlisted Uniswap V3 routers. Output goes to your wallet. An on-chain price floor based on the 30-minute TWAP rejects fills too far below the reference price, and the keeper minimum can only tighten that floor. Per-trade caps, daily caps, and deadline are also enforced. Setup asks for USDC and WETH approvals on each selected network. Network gas applies. No platform fee is charged.";
  }
  if (op === "swap-v2") {
    return "On Optimism, MirrorRouterV2 can pull the approved token via allowance and swap through allowlisted Uniswap V3 routers. Output goes to your wallet. An on-chain price floor rejects fills more than 1% below the reference price, and the keeper minimum can only tighten that floor. Per-trade caps, daily caps, and deadline are also enforced. The Base and Arbitrum routers currently record signals only until swap-capable routers are deployed on those chains. Network gas applies. No platform fee is charged.";
  }
  return "On Optimism and Arbitrum, the current MirrorRouter only records signals and cannot spend USDC or execute swaps. The Base router currently records signals only until a swap-capable router is deployed there. Setup may still request a USDC approval. Network gas applies. No platform fee is charged.";
}
import { liveExecutionNetworksLabel } from "@/lib/network-config";
import type { ExecutionChainConfig } from "@/lib/execution-config";
import { isXrplAddress } from "@/lib/validation";
import { DisclaimerBanner } from "./DisclaimerBanner";
import { switchToBscForTarget } from "@/lib/bsc-wallet-switch";
import {
  BATCH_SETUP_CHAIN_IDS,
  BatchSetupError,
  buildSendCallsRequest,
  buildSetupCalls,
  fetchSponsorshipAvailability,
  getChainCapabilities,
  sendSetupBatch,
  type ChainCapabilities,
  type Eip1193Like,
} from "@/lib/eip5792";

const ALL_CHAINS: Chain[] = WATCH_CHAINS;

/** Canonical WETH on each Pro EVM execution chain. */
const WETH_BY_CHAIN: Partial<Record<Chain, `0x${string}`>> = {
  optimism: "0x4200000000000000000000000000000000000006",
  base: "0x4200000000000000000000000000000000000006",
  arbitrum: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
};

/** True when the chain's configured MirrorRouter is a swap-capable MirrorRouterV2. */
function isV2SwapChain(chain: Chain): boolean {
  const cap = getMirrorRouterCapability(chain);
  if (chain === "base") return cap === "base-swap";
  if (chain === "optimism" || chain === "arbitrum") return cap === "swap-v2";
  return false;
}

export function MirrorConfigForm({
  alphaWallet,
  isBscTarget = false,
  showSolanaConnect = false,
}: {
  alphaWallet: string;
  isBscTarget?: boolean;
  showSolanaConnect?: boolean;
}) {
  const { connector, isConnected } = useAccount();
  const bscSwitchAttempted = useRef(false);
  useEffect(() => {
    if (!isConnected) {
      bscSwitchAttempted.current = false;
      return;
    }
    if (!isBscTarget || !connector || bscSwitchAttempted.current) return;
    bscSwitchAttempted.current = true;
    void connector.getProvider().then((provider) =>
      switchToBscForTarget(provider as Parameters<typeof switchToBscForTarget>[0], true),
    ).catch(() => undefined);
  }, [connector, isBscTarget, isConnected]);

  const address = useWalletAddress();
  if (!address) {
    return (
      <div className="rounded-xl border border-border bg-surface p-6 text-center">
        <p className="text-muted">Connect your wallet to configure mirroring.</p>
        <div className="mx-auto mt-4 max-w-sm text-left">
          <EvmWalletPicker />
        </div>
        {showSolanaConnect && <ConnectSolana />}
      </div>
    );
  }

  return (
    <WalletGate address={address}>
      <MirrorForm address={address} alphaWallet={alphaWallet} />
    </WalletGate>
  );
}

function MirrorForm({ address, alphaWallet }: { address: string; alphaWallet: string }) {
  const { chainId } = useAccount();
  const { switchChainAsync } = useSwitchChain();
  const [mode, setMode] = useState<MirrorMode>("paper");
  const [perTradeCap, setPerTradeCap] = useState(500);
  const [dailyCap, setDailyCap] = useState(2000);
  const [userRatio, setUserRatio] = useState(10);
  const [slippageBps, setSlippageBps] = useState(100);
  const isXrplTarget = isXrplAddress(alphaWallet);
  const [chains, setChains] = useState<Chain[]>(isXrplTarget ? ["xrpl"] : defaultLiveMirrorChainKeys());
  const [status, setStatus] = useState<
    "idle" | "saving" | "onchain" | "saved" | "error"
  >("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [txStep, setTxStep] = useState<string | null>(null);
  const [plan, setPlan] = useState<PlanId>("free");
  const [mirrorCount, setMirrorCount] = useState(0);

  useEffect(() => {
    if (!address) return;
    Promise.all([
      walletFetch(`/api/subscriptions?user=${address}`).then((r) => r.json()),
      walletFetch(`/api/mirrors?user=${address}`).then((r) => r.json()),
    ]).then(([subData, mirrorData]) => {
      setPlan((subData.subscription as Subscription)?.plan ?? "free");
      setMirrorCount(mirrorData.mirrors?.length ?? 0);
    });
  }, [address]);

  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const { data: connectorClient } = useConnectorClient();
  const [sponsorship, setSponsorship] = useState<{ enabled: boolean; chains: number[] }>({
    enabled: false,
    chains: [],
  });
  const [capabilities, setCapabilities] = useState<Record<number, ChainCapabilities>>({});

  useEffect(() => {
    let cancelled = false;
    void fetchSponsorshipAvailability().then((value) => {
      if (!cancelled) setSponsorship(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const provider = connectorClient?.transport as Eip1193Like | undefined;
    if (!provider?.request || !address?.startsWith("0x")) {
      setCapabilities({});
      return;
    }
    void Promise.all(
      BATCH_SETUP_CHAIN_IDS.map(async (id) => [id, await getChainCapabilities(provider, address, id)] as const),
    ).then((entries) => {
      if (!cancelled) setCapabilities(Object.fromEntries(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [connectorClient, address]);

  function toggleChain(chain: Chain) {
    setChains((prev) =>
      prev.includes(chain) ? prev.filter((c) => c !== chain) : [...prev, chain],
    );
  }

  function batchEligible(cfg: ExecutionChainConfig) {
    const id = cfg.viemChain.id;
    return (BATCH_SETUP_CHAIN_IDS as readonly number[]).includes(id) && capabilities[id]?.atomic === true;
  }

  function sponsoredEligible(cfg: ExecutionChainConfig) {
    const id = cfg.viemChain.id;
    return (
      batchEligible(cfg) &&
      capabilities[id]?.paymaster === true &&
      sponsorship.enabled &&
      sponsorship.chains.includes(id)
    );
  }

  /** Tries the EIP-5792 one-confirmation batch. Returns false when the caller should use the sequential flow. */
  async function tryBatchedSetupForChain(cfg: ExecutionChainConfig, routerAddress: `0x${string}`) {
    const provider = connectorClient?.transport as Eip1193Like | undefined;
    if (!provider?.request || !batchEligible(cfg)) return false;

    setTxStep(`Switch to ${cfg.label}...`);
    if (chainId !== cfg.viemChain.id) {
      await switchChainAsync({ chainId: cfg.viemChain.id });
    }

    const calls = buildSetupCalls({
      routerAddress,
      alphaWallet,
      usdcAddress: cfg.usdcAddress,
      wethAddress: WETH_BY_CHAIN[cfg.chainKey],
      perTradeCap,
      dailyCap,
      userRatio,
      slippageBps,
      includeV2Steps: isV2SwapChain(cfg.chainKey),
      normalizeAddress: (value) => getAddress(value.toLowerCase() as `0x${string}`),
    });
    const sponsored = sponsoredEligible(cfg);
    const paymasterUrl =
      sponsored && typeof window !== "undefined" ? `${window.location.origin}/api/paymaster` : undefined;

    const attempt = async (url?: string) => {
      setTxStep(
        url
          ? `Confirm 1-click gas-sponsored setup on ${cfg.label} (check your phone)...`
          : `Confirm 1-click setup on ${cfg.label} (check your phone)...`,
      );
      await sendSetupBatch(
        provider,
        buildSendCallsRequest({ from: address, chainId: cfg.viemChain.id, calls, paymasterUrl: url }),
      );
    };

    try {
      await attempt(paymasterUrl);
      return true;
    } catch (err) {
      if (err instanceof BatchSetupError && err.kind === "unsupported") {
        if (paymasterUrl) {
          // Sponsorship rejected/unsupported by the wallet: retry the same batch without it.
          try {
            await attempt(undefined);
            return true;
          } catch (retryErr) {
            if (retryErr instanceof BatchSetupError && retryErr.kind === "unsupported") return false;
            throw retryErr;
          }
        }
        return false;
      }
      throw err;
    }
  }

  async function submitOnChainForChain(cfg: ExecutionChainConfig) {
    const routerAddress = getMirrorRouterAddressForChain(cfg.chainKey);
    if (!routerAddress) return;

    if (await tryBatchedSetupForChain(cfg, routerAddress)) return;

    setTxStep(`Switch to ${cfg.label}...`);
    if (chainId !== cfg.viemChain.id) {
      await switchChainAsync({ chainId: cfg.viemChain.id });
    }

    setTxStep(`Confirm setMirrorConfig on ${cfg.label} (check your phone)...`);
    const configHash = await writeContractAsync({
      address: routerAddress,
      abi: mirrorRouterAbi,
      functionName: "setMirrorConfig",
      args: [
        getAddress(alphaWallet.toLowerCase() as `0x${string}`),
        BigInt(perTradeCap) * BigInt(1_000_000),
        BigInt(dailyCap) * BigInt(1_000_000),
        BigInt(userRatio * 100),
      ],
      chainId: cfg.viemChain.id,
    });
    if (publicClient) {
      await publicClient.waitForTransactionReceipt({ hash: configHash });
    }

    setTxStep(`Confirm USDC approve on ${cfg.label}...`);
    const allowance = parseUnits(String(perTradeCap * 4), 6);
    const approveHash = await writeContractAsync({
      address: cfg.usdcAddress,
      abi: erc20ApproveAbi,
      functionName: "approve",
      args: [routerAddress, allowance],
      chainId: cfg.viemChain.id,
    });
    if (publicClient) {
      await publicClient.waitForTransactionReceipt({ hash: approveHash });
    }

    // MirrorRouterV2 sells pull WETH from the user. USDC-only approval cannot fund sells.
    const v2SwapChain = isV2SwapChain(cfg.chainKey);
    if (v2SwapChain) {
      setTxStep(`Confirm WETH approve on ${cfg.label}...`);
      const wethApprove = await writeContractAsync({
        address: WETH_BY_CHAIN[cfg.chainKey]!,
        abi: erc20ApproveAbi,
        functionName: "approve",
        args: [routerAddress, parseUnits("2", 18)],
        chainId: cfg.viemChain.id,
      });
      if (publicClient) {
        await publicClient.waitForTransactionReceipt({ hash: wethApprove });
      }
      setTxStep(`Confirm slippage limit on ${cfg.label}...`);
      const slipHash = await writeContractAsync({
        address: routerAddress,
        abi: mirrorRouterV2Abi,
        functionName: "setUserSlippageBps",
        args: [BigInt(slippageBps)],
        chainId: cfg.viemChain.id,
      });
      if (publicClient) {
        await publicClient.waitForTransactionReceipt({ hash: slipHash });
      }
    }
  }

  async function submitOnChainConfig() {
    if (!address) return false;

    const execChains = liveExecutionChainsWithRouter(chains);
    if (execChains.length === 0) return false;

    for (const cfg of execChains) {
      await submitOnChainForChain(cfg);
    }

    setTxStep(null);
    return true;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!address) return;
    setStatus("saving");
    setErrorMsg(null);

    if (!isXrplTarget && mode === "live" && !address.startsWith("0x")) {
      setStatus("error");
      setErrorMsg("Connect an EVM wallet for live router mirroring.");
      return;
    }

    if (!isXrplTarget && mode === "live" && plan !== "pro") {
      setStatus("error");
      setErrorMsg("Live mirroring requires Pro. Upgrade at /pricing.");
      return;
    }

    const planLimits = plans[plan];
    if (mode === "paper" && mirrorCount >= planLimits.maxPaperMirrors) {
      setStatus("error");
      setErrorMsg(
        `Free plan allows ${planLimits.maxPaperMirrors} paper mirrors. Upgrade to Pro for more.`,
      );
      return;
    }

    try {
      const res = await walletFetch("/api/mirrors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userAddress: address,
          alphaWallet,
          mode,
          perTradeCapUsd: perTradeCap,
          dailyCapUsd: dailyCap,
          userRatioPct: userRatio,
          allowedChains: chains,
        }),
      });
      if (!res.ok) throw new Error("Failed to save mirror config");

      if (isXrplTarget) {
        setStatus("saved");
        setErrorMsg("XRPL mirror saved. Swap signals from XRPL will queue on your dashboard for paper review or client-side signing (non-custodial).");
        return;
      }

      if (mode === "live") {
        const execChains = liveExecutionChainsWithRouter(chains);
        if (execChains.length === 0) {
          setStatus("saved");
          setErrorMsg(
            `Config saved. Deploy MirrorRouter on ${liveExecutionSummary()} to enable on-chain txs for those chains.`,
          );
          return;
        }
        setStatus("onchain");
        await submitOnChainConfig();
      }

      setStatus("saved");
    } catch (err) {
      setStatus("error");
      const msg = err instanceof Error ? err.message : "Something went wrong";
      setErrorMsg(
        msg.includes("User rejected") || msg.includes("denied")
          ? "Transaction cancelled in MetaMask. Click Enable live mirror to try again."
          : msg.includes("chain") || msg.includes("Chain")
            ? `Switch MetaMask to the correct network (${liveExecutionNetworksLabel()}), then try again.`
            : msg,
      );
      setTxStep(null);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      <DisclaimerBanner />

      <div className="rounded-xl border border-border bg-surface p-5 space-y-4">
        <div>
          <label className="text-sm font-medium">Mode</label>
          <div className="mt-2 flex gap-3">
            {(["paper", "live"] as MirrorMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`rounded-lg border px-4 py-2 text-sm capitalize ${
                  mode === m
                    ? "border-accent bg-accent/10 text-accent"
                    : "border-border text-muted"
                }`}
              >
                {m === "paper" ? "Paper (simulate)" : "Live"}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs text-muted">
            {isXrplTarget
              ? "XRPL mirroring is strictly non-custodial (paper or client-signed signals from XRPL — private keys are never stored or used on the server)."
              : "Paper simulates when we detect activity on your allowed chains."}
          </p>
          <p className="mt-1 text-xs text-muted hidden"> Live submits on-chain
            txs on {liveExecutionSummary()} — MetaMask will prompt per network for config + USDC.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <label className="text-sm">
            Max per trade (USD)
            <input
              type="number"
              value={perTradeCap}
              onChange={(e) => setPerTradeCap(Number(e.target.value))}
              className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Max daily (USD)
            <input
              type="number"
              value={dailyCap}
              onChange={(e) => setDailyCap(Number(e.target.value))}
              className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
            />
          </label>
          <label className="text-sm">
            Size vs alpha (%)
            <input
              type="number"
              min={1}
              max={100}
              value={userRatio}
              onChange={(e) => setUserRatio(Number(e.target.value))}
              className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
            />
          </label>
        </div>

        {chains.some((c) => isV2SwapChain(c)) && (
          <label className="block text-sm">
            Max slippage vs reference price (bps, 1–100)
            <input
              type="number"
              min={1}
              max={100}
              value={slippageBps}
              onChange={(e) => setSlippageBps(Math.max(1, Math.min(100, Number(e.target.value) || 1)))}
              className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2"
            />
          </label>
        )}

        <div>
          <p className="text-sm font-medium">Allowed chains</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {ALL_CHAINS.map((chain) => (
              <button
                key={chain}
                type="button"
                onClick={() => toggleChain(chain)}
                className={`rounded-lg border px-3 py-1.5 text-sm ${
                  chains.includes(chain)
                    ? "border-accent bg-accent/10 text-accent"
                    : "border-border text-muted"
                }`}
              >
                {chainLabels[chain]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {mode === "live" && plan !== "pro" && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm">
          <p>
            Live mirroring requires{" "}
            <Link href="/pricing" className="text-accent underline">
              Pro ($29/mo)
            </Link>
            . $29/mo, renews monthly until cancelled. No per-trade platform fee is currently charged.
          </p>
        </div>
      )}

      {mode === "live" && plan === "pro" && (
        <div className="rounded-lg border border-border bg-surface-2 px-4 py-3 text-sm text-muted space-y-1">
          <p>
            <strong className="text-foreground">Live flow:</strong> saves config →{" "}
            {liveExecutionChainsWithRouter(chains).length > 0
              ? `prompts setMirrorConfig + USDC on ${liveExecutionChainsWithRouter(chains).map((c) => c.label).join(", ")}`
              : "on-chain txs pending MirrorRouter deployment for selected chains"}
          </p>
          <p>{liveMirrorSetupCopy()}</p>
          {liveExecutionChainsWithRouter(chains).some((cfg) => batchEligible(cfg)) && (
            <p className="text-xs text-accent">
              {liveExecutionChainsWithRouter(chains).some((cfg) => sponsoredEligible(cfg))
                ? "1-click gas-sponsored setup available: your wallet can confirm all setup steps on " +
                  liveExecutionChainsWithRouter(chains)
                    .filter((cfg) => sponsoredEligible(cfg))
                    .map((cfg) => cfg.label)
                    .join(", ") +
                  " in one confirmation with network fees sponsored."
                : "1-click setup available: your wallet can confirm all setup steps on " +
                  liveExecutionChainsWithRouter(chains)
                    .filter((cfg) => batchEligible(cfg))
                    .map((cfg) => cfg.label)
                    .join(", ") +
                  " in one confirmation."}
            </p>
          )}
          {liveExecutionChainsWithRouter(chains).map((cfg) => (
            <p key={cfg.chainKey} className="font-mono text-xs">
              {cfg.label} router: {getMirrorRouterAddressForChain(cfg.chainKey)}
            </p>
          ))}
        </div>
      )}

      {txStep && (
        <p className="text-center text-sm text-accent animate-pulse">{txStep}</p>
      )}

      <button
        type="submit"
        disabled={status === "saving" || status === "onchain" || chains.length === 0}
        className="w-full rounded-xl bg-accent py-3 font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-50"
      >
        {status === "saving"
          ? "Saving..."
          : status === "onchain"
            ? "Confirm in wallet..."
            : mode === "paper"
              ? "Start paper mirror"
              : "Enable live mirror"}
      </button>

      {status === "saved" && (
        <div className="rounded-xl border border-accent/40 bg-accent/15 px-5 py-4 text-center space-y-3">
          <p className="font-semibold text-accent">
            {mode === "live" ? "Live mirror enabled" : "Paper mirror started"}
          </p>
          <p className="text-sm text-muted">
            Config saved{mode === "live" ? " and on-chain txs confirmed" : ""}.
          </p>
          <Link
            href="/dashboard"
            className="inline-block rounded-lg bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90"
          >
            Open Dashboard →
          </Link>
          {errorMsg && <p className="text-sm text-muted">{errorMsg}</p>}
        </div>
      )}
      {status === "error" && (
        <p className="text-center text-sm text-red-400">
          {errorMsg ?? "Failed to save. Try again."}
        </p>
      )}
    </form>
  );
}
