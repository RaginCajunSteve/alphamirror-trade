import solc from "solc";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  path.join(__dirname, "..", "contracts", "MirrorRouterV2.sol"),
  "utf-8",
);

const input = {
  language: "Solidity",
  sources: { "MirrorRouterV2.sol": { content: source } },
  settings: {
    evmVersion: "shanghai",
    viaIR: true,
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode"] } },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));
if (output.errors?.some((e) => e.severity === "error")) {
  console.error(output.errors.map((e) => e.formattedMessage).join("\n"));
  process.exit(1);
}

const artifact = output.contracts["MirrorRouterV2.sol"].MirrorRouterV2;
const outDir = path.join(__dirname, "..", "lib", "contracts");
mkdirSync(outDir, { recursive: true });

writeFileSync(
  path.join(outDir, "mirror-router-v2-artifact.json"),
  JSON.stringify({ abi: artifact.abi, bytecode: artifact.evm.bytecode.object }, null, 2),
);

console.log("Compiled MirrorRouterV2 → lib/contracts/mirror-router-v2-artifact.json");
