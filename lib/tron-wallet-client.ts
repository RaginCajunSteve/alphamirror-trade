"use client";

import { WALLETCONNECT_PROJECT_ID } from "./wagmi-config";
import { SUNSWAP_SELECTORS, SUNSWAP_V2_ROUTER, validateSunSwapTemplate, type SunSwapTemplate } from "./tron";
import { isTronAddress } from "./validation";

interface TronLinkWindow extends Window {
  tronLink?: {
    ready?: boolean;
    request?: (args: { method: string }) => Promise<{ code?: number; message?: string }>;
    tronWeb?: TronWebLike;
  };
  tronWeb?: TronWebLike;
}

interface TronWebLike {
  ready?: boolean;
  defaultAddress?: { base58?: string };
  transactionBuilder?: {
    triggerSmartContract: (
      contractAddress: string,
      functionSelector: string,
      options: { feeLimit: number; callValue: number },
      parameters: Array<{ type: string; value: unknown }>,
      issuerAddress: string,
    ) => Promise<{ result?: { result?: boolean }; transaction?: unknown }>;
  };
  trx?: {
    sign: (tx: unknown) => Promise<unknown>;
    sendRawTransaction: (signedTx: unknown) => Promise<{ result?: boolean; txid?: string; message?: string }>;
  };
}

export interface TronSigner {
  mode: "injected" | "walletconnect";
  address: string;
  execute(template: SunSwapTemplate): Promise<string>;
  disconnect(): Promise<void>;
}

export function hasInjectedTron() {
  const win = window as TronLinkWindow;
  return Boolean(win.tronLink || win.tronWeb);
}

export function injectedSigner(): TronSigner | null {
  const win = window as TronLinkWindow;
  const tw = win.tronWeb?.defaultAddress?.base58 ? win.tronWeb : win.tronLink?.tronWeb;
  const address = tw?.defaultAddress?.base58;
  if (!address || !isTronAddress(address)) return null;
  return {
    mode: "injected",
    address,
    async disconnect() {
      // Injected access is managed by TronLink. Disconnect only this panel.
    },
    async execute(t) {
      validateSunSwapTemplate(t, address);
      if (!tw.transactionBuilder || !tw.trx || tw.defaultAddress?.base58 !== address) {
        throw new Error("Reconnect TronLink with the selected account.");
      }
      const params = t.functionSelector === SUNSWAP_SELECTORS.approve
        ? [{ type: "address", value: SUNSWAP_V2_ROUTER }, { type: "uint256", value: t.amountInBase }]
        : [
            ...(t.functionSelector === SUNSWAP_SELECTORS.trxIn ? [] : [{ type: "uint256", value: t.amountInBase }]),
            { type: "uint256", value: t.amountOutMinBase },
            { type: "address[]", value: t.path },
            { type: "address", value: address },
            { type: "uint256", value: t.deadline },
          ];
      const built = await tw.transactionBuilder.triggerSmartContract(
        t.contractAddress, t.functionSelector, { feeLimit: t.feeLimitSun, callValue: Number(t.callValueSun) },
        params, address,
      );
      if (!built.transaction || built.result?.result === false) throw new Error("TronLink could not build transaction.");
      const signed = await tw.trx.sign(built.transaction);
      const result = await tw.trx.sendRawTransaction(signed);
      if (!result.result || !result.txid) throw new Error(result.message || "Broadcast failed.");
      return result.txid;
    },
  };
}

export async function connectInjected() {
  const response = await (window as TronLinkWindow).tronLink?.request?.({ method: "tron_requestAccounts" });
  if (response?.code && response.code !== 200) throw new Error(response.message || "Connection declined.");
  const signer = injectedSigner();
  if (!signer) throw new Error("Unlock TronLink and approve account access.");
  return signer;
}

async function post(path: string, body: unknown) {
  const response = await fetch(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "TRON request failed.");
  return data;
}

async function createAdapter() {
  if (typeof window === "undefined") throw new Error("WalletConnect requires a browser.");
  const { WalletConnectAdapter } = await import("@tronweb3/tronwallet-adapter-walletconnect");
  return new WalletConnectAdapter({
    network: "Mainnet", // tron:0x2b6653dc
    options: {
      projectId: WALLETCONNECT_PROJECT_ID,
      metadata: {
        name: "Alpha Mirror", description: "Client-signed SunSwap swaps",
        url: window.location.origin, icons: [window.location.origin + "/favicon.ico"],
      },
    },
    allWallets: "SHOW",
    web3ModalConfig: { themeMode: "dark" },
  });
}

type Adapter = Awaited<ReturnType<typeof createAdapter>>;
let pending: Promise<Adapter> | undefined;

export function prepareTronWalletConnect() {
  return pending ??= createAdapter().catch((error) => {
    pending = undefined;
    throw error;
  });
}

export function walletConnectSigner(adapter: Adapter): TronSigner | null {
  const address = adapter.address;
  if (!address || !isTronAddress(address)) return null;
  return {
    mode: "walletconnect",
    address,
    disconnect: () => adapter.disconnect(),
    async execute(t) {
      validateSunSwapTemplate(t, address);
      const { transaction } = await post("/api/tron-dex-build", { ...t, ownerAddress: address });
      if (adapter.address !== address) throw new Error("TRON account changed. Review your quote again.");
      const signed = await adapter.signTransaction(transaction);
      const { txid } = await post("/api/tron-dex-broadcast", signed);
      return txid;
    },
  };
}

// connect() restores matching persisted sessions before opening a new pairing modal.
export async function connectTronWallet(adapter: Adapter | null) {
  if (hasInjectedTron()) return connectInjected();
  if (!adapter) throw new Error("WalletConnect is still loading.");
  await adapter.connect();
  const signer = walletConnectSigner(adapter);
  if (!signer) throw new Error("No TRON mainnet account returned.");
  return signer;
}
