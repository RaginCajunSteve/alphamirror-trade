import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import solc from "solc";
import { encodeDeployData, encodeFunctionData, decodeFunctionResult, parseEventLogs, toHex, zeroAddress } from "viem";
import artifact from "../lib/contracts/mirror-router-artifact.json" with { type: "json" };

const modulePath = process.env.GANACHE_MODULE_PATH ||
  "/home/gold/alphamirror-work/base-swaps/evm-tools/node_modules/ganache/dist/node/index.js";
// Ganache 7.9.2 ships core.js as its package entry point.
const path = !process.env.GANACHE_MODULE_PATH && !existsSync(modulePath)
  ? modulePath.replace("/dist/node/index.js", "") : modulePath;
const ganache = existsSync(path) && createRequire(import.meta.url)(path);

const mocks = `
pragma solidity ^0.8.20;
contract Token {
    mapping(address => uint) public balanceOf;
    mapping(address => mapping(address => uint)) public allowance;
    bool public fail;
    function setFail(bool value) external { fail = value; }
    function mint(address to, uint n) external { balanceOf[to] += n; }
    function approve(address to, uint n) external returns (bool) {
        allowance[msg.sender][to] = n;
        return true;
    }
    function transfer(address to, uint n) external returns (bool) {
        if (fail) return false;
        balanceOf[msg.sender] -= n;
        balanceOf[to] += n;
        return true;
    }
    function transferFrom(address from, address to, uint n) external returns (bool) {
        allowance[from][msg.sender] -= n;
        balanceOf[from] -= n;
        balanceOf[to] += n;
        return true;
    }
}
contract Holder {
    function swap(Token sell, Token buy, uint spend, uint output) external {
        sell.transferFrom(msg.sender, address(this), spend);
        buy.mint(msg.sender, output);
    }
    function reenter(bytes calldata data) external {
        (bool ok, bytes memory reason) = msg.sender.call(data);
        require(!ok && keccak256(reason) == keccak256(abi.encodeWithSignature("Error(string)", "reentrant")));
    }
    function relay(address target, bytes calldata data) external {
        (bool ok, bytes memory reason) = target.call(data);
        assembly { revert(add(reason, 32), mload(reason)) }
    }
}`;

test("compiled MirrorRouter on Ganache", { skip: !ganache }, async t => {
  const provider = ganache.provider({ logging: { quiet: true }, chain: { hardfork: "shanghai" } });
  t.after(() => provider.disconnect());
  const rpc = (method, ...params) => provider.request({ method, params });
  const [owner, keeper, user, alpha] = await rpc("eth_accounts");
  const contracts = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity", sources: { "Mocks.sol": { content: mocks } },
    settings: { evmVersion: "shanghai", outputSelection: { "*": { "*": ["abi", "evm.bytecode"] } } },
  }))).contracts["Mocks.sol"];
  async function send(from, data, to) {
    const hash = await rpc("eth_sendTransaction", { from, to, data, gas: "0x600000" });
    const receipt = await rpc("eth_getTransactionReceipt", hash);
    assert.equal(receipt.status, "0x1");
    return receipt;
  }
  async function deploy({ abi, bytecode, evm }, ...args) {
    const data = encodeDeployData({ abi, args, bytecode: "0x" + (bytecode ?? evm.bytecode.object) });
    const address = (await send(owner, data)).contractAddress;
    const encode = (functionName, ...args) => encodeFunctionData({ abi, functionName, args });
    return {
      address, encode,
      write: (from, ...args) => send(from, encode(...args), address),
      call: async (from, functionName, ...args) => decodeFunctionResult({
        abi, functionName, data: await rpc("eth_call", { from, to: address, data: encode(functionName, ...args) }, "latest"),
      }),
    };
  }
  const usd = await deploy(contracts.Token);
  const buy = await deploy(contracts.Token);
  const holder = await deploy(contracts.Holder);
  const router = await deploy(artifact, keeper, usd.address, holder.address);
  const data = (amount = 40n) => holder.encode("swap", usd.address, buy.address, amount, 90n);
  const swap = (id, { token = buy.address, amount = 50n, min = 90n, target = holder.address, payload = data() } = {}) =>
    ["executeMirrorSwap", user, alpha, toHex(id, { size: 32 }), token, amount, min, target, payload];
  const reject = (reason, ...args) => assert.rejects(router.call(keeper, ...swap(...args)), reason);
  const spent = async () => (await router.call(user, "mirrors", user, alpha))[3];
  assert.equal(await router.call(user, "supportsSwapExecution"), true);
  await reject(/mirror paused/, 1);
  await router.write(user, "setMirrorConfig", alpha, 50n, 100n, 1000n);
  await router.write(user, "pauseMirror", alpha);
  await reject(/mirror paused/, 1);
  await router.write(user, "unpauseMirror", alpha);
  await assert.rejects(router.call(user, ...swap(1)), /not keeper/);
  await assert.rejects(router.call(user, "setAllowedSwapTarget", holder.address, false), /not owner/);
  await router.write(owner, "setAllowedSwapTarget", holder.address, false);
  await reject(/target denied/, 1);
  await router.write(owner, "setAllowedSwapTarget", holder.address, true);
  for (const amount of [0n, 51n]) await reject(/trade cap/, 1, { amount });
  for (const token of [zeroAddress, usd.address]) await reject(/invalid buy token/, 1, { token });
  await reject(/zero minimum/, 1, { min: 0n });
  await usd.write(owner, "mint", user, 500n);
  await reject(/token call failed/, 1);
  await usd.write(user, "approve", router.address, 500n);
  await usd.write(owner, "mint", router.address, 3n);
  await buy.write(owner, "mint", router.address, 4n);
  await reject(/swap failed/, 1, { payload: data(51n) });
  await reject(/insufficient output/, 1, { min: 91n });
  await buy.write(owner, "setFail", true);
  await reject(/token call failed/, 1);
  await buy.write(owner, "setFail", false);
  await router.write(owner, "setKeeper", holder.address);
  const nested = holder.encode("reenter", router.encode(...swap(2)));
  // The holder succeeds only if the nested call hit the reentrancy guard.
  await assert.rejects(holder.call(user, "relay", router.address, router.encode(...swap(1, { payload: nested }))), /insufficient output/);
  await router.write(owner, "setKeeper", keeper);
  assert.equal(await spent(), 0n);
  assert.equal(await router.call(keeper, ...swap(1)), 90n);
  const receipt = await router.write(keeper, ...swap(1));
  const [event] = parseEventLogs({ abi: artifact.abi, logs: receipt.logs, eventName: "MirrorSwapExecuted" });
  assert.equal(event.args.buyAmount, 90n);
  assert.equal(await usd.call(user, "balanceOf", user), 460n);
  assert.equal(await buy.call(user, "balanceOf", user), 90n);
  assert.equal(await usd.call(user, "balanceOf", router.address), 3n);
  assert.equal(await buy.call(user, "balanceOf", router.address), 4n);
  assert.equal(await usd.call(user, "allowance", router.address, holder.address), 0n);
  await reject(/replay/, 1);
  await router.write(keeper, ...swap(2, { payload: data(50n) }));
  assert.equal(await spent(), 100n);
  await reject(/daily cap/, 3);
  await rpc("evm_increaseTime", 86400);
  await rpc("evm_mine");
  await router.write(keeper, ...swap(3));
  assert.equal(await spent(), 50n);
});
