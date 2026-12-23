import test from 'node:test';
import assert from 'node:assert/strict';
import { switchToBscForTarget } from '../lib/bsc-wallet-switch.ts';

test('BSC target requests switch to 0x38', async () => {
  const calls = [];
  const provider = { request: async (call) => calls.push(call) };
  assert.equal(await switchToBscForTarget(provider, true), true);
  assert.deepEqual(calls.map((call) => call.method), ['wallet_switchEthereumChain']);
  assert.equal(calls[0].params[0].chainId, '0x38');
});

test('unknown BSC chain is added then switched', async () => {
  const calls = [];
  const provider = { request: async (call) => {
    calls.push(call);
    if (call.method === 'wallet_switchEthereumChain') {
      if (calls.filter((item) => item.method === call.method).length === 1) throw { code: 4902 };
    }
  } };
  assert.equal(await switchToBscForTarget(provider, true), true);
  assert.deepEqual(calls.map((call) => call.method), ['wallet_switchEthereumChain', 'wallet_addEthereumChain', 'wallet_switchEthereumChain']);
  assert.equal(calls[1].params[0].chainName, 'BNB Smart Chain');
});

test('wrapped unrecognized-chain error also adds BSC', async () => {
  const methods = [];
  const provider = { request: async ({ method }) => {
    methods.push(method);
    if (method === 'wallet_switchEthereumChain' && methods.filter((item) => item === method).length === 1) {
      throw { code: -32603, message: 'Unrecognized chain' };
    }
  } };
  assert.equal(await switchToBscForTarget(provider, true), true);
  assert.deepEqual(methods, ['wallet_switchEthereumChain', 'wallet_addEthereumChain', 'wallet_switchEthereumChain']);
});

test('non-BSC target does not request a switch', async () => {
  let count = 0;
  assert.equal(await switchToBscForTarget({ request: async () => { count++; } }, false), false);
  assert.equal(count, 0);
});

test('user rejection is handled without throwing', async () => {
  const result = await switchToBscForTarget({ request: async () => { throw { code: 4001, message: 'User rejected' }; } }, true);
  assert.equal(result, false);
});
