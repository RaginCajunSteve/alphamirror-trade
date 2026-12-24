/**
 * Pure helpers for the EVM / Solana connect picker (Stage 1 multi-wallet support).
 * No React or wagmi imports so the ordering rules can be unit tested directly.
 */

/** Minimal shape of a wagmi connector used by the picker. */
export interface PickerConnectorLike {
  id: string;
  name: string;
  type: string;
  icon?: string;
  uid?: string;
}

export type PickerOptionKind = "discovered" | "metamask" | "injected" | "walletConnect";

export interface PickerOption<C extends PickerConnectorLike = PickerConnectorLike> {
  key: string;
  kind: PickerOptionKind;
  label: string;
  hint: string;
  icon?: string;
  connector: C;
}

const EXPLICIT_IDS = new Set(["injected", "metaMask", "metaMaskSDK", "walletConnect", "coinbaseWalletSDK"]);
const METAMASK_RDNS = new Set(["io.metamask", "io.metamask.mobile"]);

function rdnsOf(c: PickerConnectorLike): string {
  return c.id.toLowerCase();
}

export function isMetaMaskConnector(c: PickerConnectorLike): boolean {
  return c.id === "metaMask" || c.id === "metaMaskSDK" || METAMASK_RDNS.has(rdnsOf(c));
}

/**
 * Connectors wagmi created from EIP-6963 announcements. wagmi gives each one the
 * announcing wallet's rdns as its id (e.g. "io.rabby"), keeps type "injected",
 * and copies the wallet's name and icon.
 */
export function isDiscoveredInjected(c: PickerConnectorLike): boolean {
  return c.type === "injected" && !EXPLICIT_IDS.has(c.id);
}

/** Only render icons that are inline data images or https URLs. */
export function safeWalletIcon(icon: unknown): string | undefined {
  if (typeof icon !== "string") return undefined;
  const value = icon.trim();
  if (/^data:image\/(png|svg\+xml|jpeg|webp|gif)[;,]/i.test(value)) return value;
  if (/^https:\/\//i.test(value)) return value;
  return undefined;
}

export interface BuildPickerOptionsInput<C extends PickerConnectorLike> {
  connectors: readonly C[];
  /** Whether window.ethereum exists (null until mounted). */
  hasInjected: boolean | null;
  /** Mobile viewport / touch device. */
  mobile: boolean;
  /** Running inside a wallet app's in-app browser. */
  inAppBrowser: boolean;
}

/**
 * Builds the ordered list of EVM wallet rows:
 * - every EIP-6963 wallet wagmi discovered, with its own name and icon;
 * - the explicit MetaMask row, unless MetaMask was already discovered via EIP-6963;
 * - the generic "Browser Wallet" row only as a fallback when no EIP-6963 wallet was discovered;
 * - WalletConnect, moved to the top on mobile outside an in-app wallet browser.
 */
export function buildEvmPickerOptions<C extends PickerConnectorLike>(
  input: BuildPickerOptionsInput<C>,
): PickerOption<C>[] {
  const { connectors, hasInjected, mobile, inAppBrowser } = input;
  const seen = new Set<string>();
  const discovered: C[] = [];
  for (const c of connectors) {
    if (!isDiscoveredInjected(c)) continue;
    const dedupeKey = rdnsOf(c);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    discovered.push(c);
  }

  const discoveredMetaMask = discovered.find(isMetaMaskConnector);
  const explicitMetaMask = connectors.find((c) => c.id === "metaMask" || c.id === "metaMaskSDK");
  const genericInjected = connectors.find((c) => c.id === "injected");
  const walletConnect = connectors.find((c) => c.id === "walletConnect" || c.type === "walletConnect");

  const options: PickerOption<C>[] = [];

  for (const c of discovered) {
    options.push({
      key: `discovered:${c.id}`,
      kind: "discovered",
      label: c.name || c.id,
      hint: isMetaMaskConnector(c) ? "Browser extension" : "Installed",
      icon: safeWalletIcon(c.icon),
      connector: c,
    });
  }

  if (!discoveredMetaMask && explicitMetaMask) {
    options.push({
      key: "metamask",
      kind: "metamask",
      label: "MetaMask",
      hint: hasInjected ? "Browser extension" : "Install extension",
      icon: safeWalletIcon(explicitMetaMask.icon),
      connector: explicitMetaMask,
    });
  }

  if (discovered.length === 0 && genericInjected && hasInjected !== false) {
    options.push({
      key: "injected",
      kind: "injected",
      label: "Browser Wallet",
      hint: "Any installed wallet extension",
      connector: genericInjected,
    });
  }

  if (walletConnect) {
    const wc: PickerOption<C> = {
      key: "walletConnect",
      kind: "walletConnect",
      label: "WalletConnect",
      hint: mobile ? "Open your wallet app" : "Scan with your phone",
      icon: safeWalletIcon(walletConnect.icon),
      connector: walletConnect,
    };
    if (mobile && !inAppBrowser) options.unshift(wc);
    else options.push(wc);
  }

  return options;
}

const IN_APP_UA = /TronLink|MetaMaskMobile|Phantom|Solflare|Backpack|CoinbaseWallet|CoinbaseBrowser|Trust\b|TrustWallet|Rainbow|imToken|TokenPocket|OKApp|BitKeep|SafePal/i;

/** Heuristic: wallet in-app browsers advertise themselves in the UA, or inject a provider on mobile. */
export function detectInAppWalletBrowser(userAgent: string, mobile: boolean, hasInjectedProvider: boolean): boolean {
  if (IN_APP_UA.test(userAgent)) return true;
  return mobile && hasInjectedProvider;
}

export function detectMobile(userAgent: string, coarsePointer: boolean, viewportWidth: number): boolean {
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(userAgent)) return true;
  // iPadOS reports a desktop Safari UA; treat touch-first tablets as mobile.
  return coarsePointer && viewportWidth > 0 && viewportWidth <= 1366 && /Macintosh/i.test(userAgent);
}
