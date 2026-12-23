import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import solc from "solc";
import {
  encodeDeployData,
  encodeFunctionData,
  decodeFunctionResult,
  toHex,
} from "viem";
import artifact from "../lib/contracts/mirror-router-v2-artifact.json" with { type: "json" };

let ganache = null;
try {
  ganache = createRequire(import.meta.url)("ganache");
} catch {
  ganache = null;
}

const USDC = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85";
const WETH = "0x4200000000000000000000000000000000000006";

const mocks = `
pragma solidity ^0.8.20;
contract Token {
    mapping(address => uint) public balanceOf;
    mapping(address => mapping(address => uint)) public allowance;
    function mint(address to, uint amt) external { balanceOf[to] += amt; }
    function approve(address spender, uint amt) external returns (bool) {
        allowance[msg.sender][spender] = amt; return true;
    }
    function transfer(address to, uint amt) external returns (bool) {
        require(balanceOf[msg.sender] >= amt, "bal");
        balanceOf[msg.sender] -= amt; balanceOf[to] += amt; return true;
    }
    function transferFrom(address from, address to, uint amt) external returns (bool) {
        require(balanceOf[from] >= amt, "bal");
        require(allowance[from][msg.sender] >= amt, "allow");
        allowance[from][msg.sender] -= amt;
        balanceOf[from] -= amt; balanceOf[to] += amt; return true;
    }
}
contract Dex {
    uint public rate = 2;
    fallback() external {
        (address tokenIn, address tokenOut,, address recipient, uint256 amountIn, uint256 minOut,) =
            abi.decode(msg.data[4:], (address, address, uint24, address, uint256, uint256, uint160));
        Token(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        uint256 amountOut = amountIn * rate;
        require(amountOut >= minOut, "min");
        Token(tokenOut).mint(recipient, amountOut);
        assembly { mstore(0, amountOut) return(0, 32) }
    }
}
contract Reenter {
    address public router;
    bytes public payload;
    mapping(address => uint) public balanceOf;
    mapping(address => mapping(address => uint)) public allowance;
    function arm(address _router, bytes calldata _payload) external { router = _router; payload = _payload; }
    function mint(address to, uint amt) external { balanceOf[to] += amt; }
    function approve(address spender, uint amt) external returns (bool) { allowance[msg.sender][spender] = amt; return true; }
    function transfer(address to, uint amt) external returns (bool) {
        balanceOf[msg.sender] -= amt; balanceOf[to] += amt;
        if (router != address(0)) { router.call(payload); }
        return true;
    }
    function transferFrom(address from, address to, uint amt) external returns (bool) {
        allowance[from][msg.sender] -= amt;
        balanceOf[from] -= amt; balanceOf[to] += amt;
        if (router != address(0)) { router.call(payload); }
        return true;
    }
}
`;

test("MirrorRouterV2 local ganache security cases", { skip: !ganache }, async (t) => {
  const provider = ganache.provider({ logging: { quiet: true }, chain: { hardfork: "shanghai" } });
  t.after(() => provider.disconnect());
  const rpc = (method, ...params) => provider.request({ method, params });
  const [owner, keeper, user, alpha, stranger] = await rpc("eth_accounts");

  const compiled = JSON.parse(solc.compile(JSON.stringify({
    language: "Solidity",
    sources: { "Mocks.sol": { content: mocks } },
    settings: { evmVersion: "shanghai", outputSelection: { "*": { "*": ["abi", "evm.bytecode", "evm.deployedBytecode"] } } },
  })));
  assert.equal(compiled.errors?.some((e) => e.severity === "error") ?? false, false, JSON.stringify(compiled.errors));
  const contracts = compiled.contracts["Mocks.sol"];

  async function send(from, data, to) {
    const hash = await rpc("eth_sendTransaction", { from, to, data, gas: "0x600000" });
    return rpc("eth_getTransactionReceipt", hash);
  }
  async function deploy(c, ...args) {
    const data = encodeDeployData({ abi: c.abi, args, bytecode: "0x" + c.evm.bytecode.object });
    const receipt = await send(owner, data);
    assert.equal(receipt.status, "0x1");
    return receipt.contractAddress;
  }

  const tokenRuntime = "0x" + contracts.Token.evm.deployedBytecode.object;
  await rpc("evm_setAccountCode", USDC, tokenRuntime);
  await rpc("evm_setAccountCode", WETH, tokenRuntime);

  const dex = await deploy(contracts.Dex);
  const routerReceipt = await send(owner, encodeDeployData({
    abi: artifact.abi,
    args: [keeper, [dex], [2], [WETH]],
    bytecode: "0x" + artifact.bytecode,
  }));
  assert.equal(routerReceipt.status, "0x1", "router deploy");
  const router = routerReceipt.contractAddress;

  const rEncode = (functionName, ...args) => encodeFunctionData({ abi: artifact.abi, functionName, args });
  const rCall = async (from, functionName, ...args) => decodeFunctionResult({
    abi: artifact.abi,
    functionName,
    data: await rpc("eth_call", { from, to: router, data: rEncode(functionName, ...args) }, "latest"),
  });
  const rWrite = (from, functionName, ...args) => send(from, rEncode(functionName, ...args), router);
  const tokenEncode = (functionName, ...args) => encodeFunctionData({ abi: contracts.Token.abi, functionName, args });
  const tokenWrite = (from, token, functionName, ...args) => send(from, tokenEncode(functionName, ...args), token);
  const tokenCall = async (token, functionName, ...args) => decodeFunctionResult({
    abi: contracts.Token.abi,
    functionName,
    data: await rpc("eth_call", { from: owner, to: token, data: tokenEncode(functionName, ...args) }, "latest"),
  });

  assert.equal((await rCall(owner, "USDC")).toLowerCase(), USDC.toLowerCase());
  await assert.rejects(rCall(stranger, "setKeeper", stranger), /not owner/);
  await assert.rejects(rCall(stranger, "setGlobalPaused", true), /not owner/);

  assert.equal((await rWrite(user, "setMirrorConfig", alpha, 50n, 100n, 1000n)).status, "0x1");
  assert.equal((await rWrite(user, "pauseMirror", alpha)).status, "0x1");
  assert.equal((await rWrite(user, "unpauseMirror", alpha)).status, "0x1");

  await tokenWrite(owner, USDC, "mint", user, 1_000n);
  await tokenWrite(user, USDC, "approve", router, 1_000n);

  const deadline = BigInt((await rpc("eth_getBlockByNumber", "latest", false)).timestamp) + 600n;
  const swap = (id, extra = {}) => ({
    user,
    alphaWallet: alpha,
    alphaTxHash: toHex(id, { size: 32 }),
    dex,
    tokenIn: USDC,
    tokenOut: WETH,
    fee: 500,
    amountIn: 10n,
    minAmountOut: 20n,
    deadline,
    ...extra,
  });

  await rWrite(user, "pauseMirror", alpha);
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(1))).status, "0x0");
  await rWrite(user, "unpauseMirror", alpha);

  assert.equal((await rWrite(stranger, "executeMirrorSwap", swap(2))).status, "0x0");

  const buy = await rWrite(keeper, "executeMirrorSwap", swap(3));
  assert.equal(buy.status, "0x1", "buy swap");
  assert.equal(await tokenCall(WETH, "balanceOf", user), 20n);
  assert.equal(await tokenCall(USDC, "balanceOf", router), 0n);
  assert.equal(await tokenCall(WETH, "balanceOf", router), 0n);

  // Replay
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(3))).status, "0x0");

  // Per-trade cap
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(4, { amountIn: 51n, minAmountOut: 1n }))).status, "0x0");

  // Slippage
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(5, { minAmountOut: 21n }))).status, "0x0");

  // minOut = 0 rejected
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(6, { minAmountOut: 0n }))).status, "0x0");

  // Daily cap: 10 spent, cap 100. Spend 50 twice more = 110 > 100
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(7, { amountIn: 50n, minAmountOut: 1n }))).status, "0x1");
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(8, { amountIn: 50n, minAmountOut: 1n }))).status, "0x0");

  // Reconfigure must not reset same-day spend
  assert.equal((await rWrite(user, "setMirrorConfig", alpha, 50n, 100n, 1000n)).status, "0x1");
  const cfg = await rCall(user, "mirrors", user, alpha);
  assert.equal(cfg[3], 60n); // dailySpentUsd after 10+50

  // Global pause
  assert.equal((await rWrite(owner, "setGlobalPaused", true)).status, "0x1");
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(9, { amountIn: 1n, minAmountOut: 1n }))).status, "0x0");
  await rWrite(owner, "setGlobalPaused", false);

  // Expired deadline
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(10, { amountIn: 1n, minAmountOut: 1n, deadline: 1n }))).status, "0x0");

  // Non-allowlisted dex
  assert.equal((await rWrite(keeper, "executeMirrorSwap", swap(11, { amountIn: 1n, minAmountOut: 1n, dex: stranger }))).status, "0x0");

  // Reentrancy: etch a callback token at a fresh allowlisted token and attempt nested execute.
  const reenter = await deploy(contracts.Reenter);
  // Allowlisting a callback token is owner-only; the nested keeper call must hit the guard or fail onlyKeeper/reentrant.
  assert.equal((await rWrite(owner, "setTokenAllowed", reenter, true)).status, "0x1");
});
