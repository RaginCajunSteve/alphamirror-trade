// Regenerate with node crates/alphamirror-core/tests/address.mjs
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import * as address from "../../../lib/address-format.mjs";
import { base58Decode, TRON_ZERO_ADDRESS, TRON_TOKENS } from "../../../lib/tron.ts";

function tronCheck(input) {
  if (!address.isTronAddress(input)) return false;
  const bytes = Buffer.from(base58Decode(input.trim()));
  const sha = value => createHash("sha256").update(value).digest();
  return bytes.length === 25 && bytes[0] === 0x41 &&
    sha(sha(bytes.subarray(0, 21))).subarray(0, 4).equals(bytes.subarray(21));
}

function strKey(version, length) {
  const raw = Buffer.alloc(length + 3);
  raw[0] = version;
  for (let i = 1; i <= length; i++) raw[i] = i;
  raw.writeUInt16LE(address.crc16Xmodem(raw.subarray(0, -2)), length + 1);
  const bits = [...raw].map(b => b.toString(2).padStart(8, "0")).join("");
  return (bits + "0000").match(/.{5}/g).map(b => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(b, 2)]).join("");
}

const muxed = strKey(96, 40);
const inputs = [
  "", "☃", "0x" + "fA".repeat(20), "0X" + "a".repeat(40), "0x" + "g".repeat(40),
  "1".repeat(31), "1".repeat(32), "1".repeat(44), "1".repeat(45), "O".repeat(32),
  "\ufeff" + "S".repeat(33) + " ", "\u0085" + "S".repeat(32),
  "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh", "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTx",
  " rrrrrrrrrrrrrrrrrrrrrhoLvTp\n", "r".repeat(35), "r".repeat(36),
  TRON_ZERO_ADDRESS, TRON_TOKENS.USDT.address, TRON_ZERO_ADDRESS.slice(0, -1) + "c",
  "T".repeat(34), "T".repeat(35), "T" + "0".repeat(33),
  strKey(48, 32), " " + strKey(16, 32), muxed, muxed.slice(0, -1) + "B",
  strKey(96, 32), strKey(48, 40), strKey(0, 32), "G".repeat(56), strKey(48, 32).toLowerCase(),
];
const cases = inputs.map(input => {
  const decoded = address.decodeStellarStrKey(input);
  return {
    input, chain: address.detectAddressChain(input),
    alpha: address.ALPHA_WALLET_RE.test(input.trim()),
    evm: address.EVM_ADDRESS_RE.test(input.trim()), solana: address.isSolanaAddress(input),
    xrpl: address.isXrplAddress(input), tron: address.isTronAddress(input), tronCheck: tronCheck(input),
    stellar: address.isStellarAddress(input), contract: address.isStellarContractId(input),
    muxed: address.isStellarMuxedAddress(input), payload: decoded && [...decoded.bytes],
  };
});
writeFileSync(new URL("address.json", import.meta.url), JSON.stringify(cases, null, 2) + "\n");
