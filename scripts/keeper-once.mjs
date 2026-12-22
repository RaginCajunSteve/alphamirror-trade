import { startKeeper } from "./keeper.mjs";

await startKeeper({ once: true });
console.log("Single keeper tick complete.");
