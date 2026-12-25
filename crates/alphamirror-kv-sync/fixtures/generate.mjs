// Regenerate offline with node crates/alphamirror-kv-sync/fixtures/generate.mjs.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { collectPushEntries, parseBulkGetValues, chunkBulkPutEntries } from "../../../scripts/alchemy-cache-kv-sync.mjs";

const files = {
  "block-ts:v1:eth:0x17": "2026-01-01T00:00:00.000Z",
  "alchemy-xfer-cursor:v1:abc": '{"v":1,"rows":["é"]}',
  "block-ts:v1:empty": "",
  "block-ts:v1:invalid key": "skip",
  "other": "skip"
};
const stdout = 'notice\n' + JSON.stringify({
  plain: "a", wrapped: { value: "b", metadata: {} },
  object: { value: { z: 1, rows: ["a b", true], a: {} } },
  skip: null, extra: 1, missing: { value: null }
}, null, 2);
const dir = mkdtempSync(join(tmpdir(),"kv-parity-"));
try {
  for (const [key, value] of Object.entries(files)) writeFileSync(join(dir,key),value);
  const entries = collectPushEntries(dir);
  save("alchemy", { files, stdout, values: parseBulkGetValues(stdout), entries,
    batches: chunkBulkPutEntries(entries,10000,128) });
} finally {
  rmSync(dir, { recursive: true });
}

const now = 1700000000123;
const evm = "0x" + "Ac".repeat(20);
const sol = "Ab".repeat(20);
const page = (...data) => ({ code:"000000", data:{ data } });
const pages = [
  [page({ tag: "hot", address: evm, score: 2.5 }, {}, null),page({address:evm.toLowerCase()}, { address:"invalid" })],
  [page(),page()],
  [page({ address:sol }),page()],
];
const body = (...list) => ({ code:"000000", data:{list} });
const cases = [
  [evm, ["solana","base","bsc"], body(
    { remainQty:" 2 ",symbol:"A",name:"Coin",price:"0.0625",contractAddress:"123",percentChange24h:"-12.5",riskLevel:"LOW" },
    { remainQty:"0.1",price:"" }, {remainQty:0}, { remainQty:"NaN" }, {remainQty:-1})],
  [sol, [], body(...Array.from({length:17},(_,i)=>({ remainQty:i+1, price:"2", symbol:String(i) })))],
  [evm,["ethereum"],body({remainQty:1,price:"1e-7"})],
  [evm,["bsc"],body()],
  [evm,["base"],{code:"error"}],
  [evm,["polygon"],body()],
  ["invalid",["bsc"],body()],
];
// The incumbent script has no exports. Evaluate its functions with fixed
// time and fake fetch, omitting imports and its auto-starting main call.
const source = readFileSync(new URL("../../../scripts/binance-web3-kv-sync.mjs",import.meta.url),"utf8");
let response;
const api = runInNewContext(source.slice(source.indexOf("const KV_NAMESPACE_ID"),source.indexOf("async function main()"))
  + "\n({leaderboardPeriod,holdingsFor,KV_TTL})", {
  Date: class extends Date { static now(){return now;} },
  process:{env:{},argv:[]}, URLSearchParams, AbortSignal, console,
  fetch:async()=>({ok:true,json:()=>response.shift()}),
});
const periods = {};
for(const [i,p] of ["30d","90d","7d"].entries()){
  response = [...pages[i]];
  periods[p] = await api.leaderboardPeriod(p);
}
const expected = [];
for (const [address, chains, payload] of cases){
  response = [payload];
  const h = await api.holdingsFor(address,chains);
  expected.push(h && {key:h.key,value:JSON.stringify(h.value),expiration_ttl:api.KV_TTL});
}
save("binance",{now,pages,cases,expected,leaderboard:{
  key:"binance-bsc-leaderboard:v1",value:JSON.stringify({fetchedAt:now,periods}),expiration_ttl:api.KV_TTL
}});

function save(name,value){
  writeFileSync(new URL(name+".json",import.meta.url),JSON.stringify(value,null,2)+"\n");
}
