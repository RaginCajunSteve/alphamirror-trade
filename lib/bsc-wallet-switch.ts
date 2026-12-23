export type Eip1193Provider = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
};

export const BSC_CHAIN_ID = "0x38";

function isUnknownChain(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; message?: unknown; data?: unknown };
  const message = typeof value.message === "string" ? value.message.toLowerCase() : "";
  const nested = value.data && typeof value.data === "object"
    ? String((value.data as { message?: unknown }).message ?? "").toLowerCase()
    : "";
  return value.code === 4902 || ((value.code === -32603 || value.code === -32000) &&
    /unknown chain|unrecognized chain|chain .*not .*added|not been added/.test(`${message} ${nested}`));
}

export async function switchToBscForTarget(
  provider: Eip1193Provider,
  isBscTarget: boolean,
): Promise<boolean> {
  if (!isBscTarget) return false;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BSC_CHAIN_ID }] });
    return true;
  } catch (error) {
    if (!isUnknownChain(error)) return false;
  }

  try {
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: BSC_CHAIN_ID,
        chainName: "BNB Smart Chain",
        nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
        rpcUrls: ["https://bsc-datasync.bnbchain.org"],
        blockExplorerUrls: ["https://bscscan.com"],
      }],
    });
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BSC_CHAIN_ID }] });
    return true;
  } catch {
    // A user can reject either wallet prompt. Connection/sign-in should continue.
    return false;
  }
}
