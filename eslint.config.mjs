import { dirname } from "path";
import { fileURLToPath } from "url";
import { FlatCompat } from "@eslint/eslintrc";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const compat = new FlatCompat({
  baseDirectory: __dirname,
});

const eslintConfig = [
  // .agents/ holds unmodified vendored third-party agent skills (XRPL, Binance), not app code.
  { ignores: [".next/", ".open-next/", ".wrangler/", "next-env.d.ts", ".agents/"] },
  ...compat.extends("next/core-web-vitals", "next/typescript"),
];

export default eslintConfig;
