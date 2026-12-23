/**
 * Builds an UNSIGNED MirrorRouterV2 deployment transaction for OP Mainnet.
 * No private keys, no signing, no broadcast. The owner fills nonce/gas and signs.
 */
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { encodeAbiParameters, concat } from "viem";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const artifact = JSON.parse(
  readFileSync(path.join(ROOT, "lib", "contracts", "mirror-router-v2-artifact.json"), "utf8"),
);

const KEEPER = "0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946";
const SR02 = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
const SR = "0xE592427A0AEce92De3Edee1F18E0157C05861564";
const WETH = "0x4200000000000000000000000000000000000006";

const encoded = encodeAbiParameters(
  [
    { type: "address" },
    { type: "address[]" },
    { type: "uint8[]" },
    { type: "address[]" },
  ],
  [KEEPER, [SR02, SR], [2, 1], [WETH]],
);

const bytecode = artifact.bytecode.startsWith("0x") ? artifact.bytecode : `0x${artifact.bytecode}`;
const data = concat([bytecode, encoded]);

const outDir = path.join(ROOT, "contracts", "deploy");
mkdirSync(outDir, { recursive: true });

const tx = {
  chainId: 10,
  to: null,
  value: "0x0",
  data,
  note: "UNSIGNED. nonce, gasLimit, and fees intentionally omitted. Owner signs in their own wallet. Do not broadcast from CI or agents.",
};

writeFileSync(path.join(outDir, "unsigned-deploy-tx.json"), JSON.stringify(tx, null, 2));
writeFileSync(
  path.join(outDir, "constructor-args.json"),
  JSON.stringify(
    { keeper: KEEPER, dexRouters: [SR02, SR], dexKinds: [2, 1], tokens: [WETH], encoded },
    null,
    2,
  ),
);

console.log("Wrote unsigned MirrorRouterV2 deploy data to contracts/deploy/");
console.log("deploy data bytes", (data.length - 2) / 2);
