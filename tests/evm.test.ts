import { describe, expect, it } from 'vitest';
import {
  EvmRpcClient,
  EvmRpcError,
  checksumAddress,
  computeCctpWithdrawId,
  computeCreate2Address,
  evmAddressFromPrivateKey,
  evmAddressToBytes32,
  keccak256Hex,
  normalizeEvmAddress,
  recoverWithdrawalSigner,
  rlpEncode,
  signEip1559Transaction,
  encodeRotateSignerBySigCall,
  encodeRotateSignerCall,
  recoverRotateSignerAuthority,
  signRotateSigner,
  signWithdrawalVoucher,
  slotIdToBytes32,
} from '../src/evm';

const TEST_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TEST_ADDR = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

describe('evm primitives', () => {
  it('derives EIP-55 address from private key and validates checksums', () => {
    expect(evmAddressFromPrivateKey(TEST_PK)).toBe(TEST_ADDR);
    expect(normalizeEvmAddress(TEST_ADDR.toLowerCase())).toBe(TEST_ADDR);
    expect(normalizeEvmAddress(TEST_ADDR.toUpperCase().replace('0X', '0x'))).toBe(TEST_ADDR);
    expect(normalizeEvmAddress(TEST_ADDR)).toBe(TEST_ADDR);
    // Flip case of one hex letter to break EIP-55 checksum
    const broken = '0xf39fd6e51aad88F6F4ce6aB8827279cffFb92266';
    expect(normalizeEvmAddress(broken)).toBeNull();
    expect(checksumAddress(TEST_ADDR.toLowerCase())).toBe(TEST_ADDR);
  });

  it('maps arbitrary slotId or raw bytes32 deterministically', () => {
    const a = slotIdToBytes32('user_123');
    const b = slotIdToBytes32('user_123');
    expect(a).toBe(b);
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    const raw = '0x' + 'ab'.repeat(32);
    expect(slotIdToBytes32('0x' + 'AB'.repeat(32))).toBe(raw);
  });

  it('computes CREATE2 address deterministically', () => {
    const router = '0x8601f9C5a12C658ac6aBe7fB1c3D37bfbc6CFAca';
    const salt = slotIdToBytes32('alice');
    const hash = '0x80bd2bb51c83921cc009a64568d42df6ed59b609b7bbc08a75bc3b00345c790a';
    const addr = computeCreate2Address(router, salt, hash);
    expect(addr).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(normalizeEvmAddress(addr)).toBe(addr);
  });

  it('signs and recovers EIP-712 BaseVault withdrawal vouchers', () => {
    const params = {
      chainId: 8453n,
      vaultAddress: '0x1111111111111111111111111111111111111111',
      withdrawIdHex: keccak256Hex('w-1'),
      recipient: '0x2222222222222222222222222222222222222222',
      amountUsdcRaw: 1_500_000n,
    };
    const sig = signWithdrawalVoucher(TEST_PK, params);
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/);
    expect(recoverWithdrawalSigner(sig, params)).toBe(TEST_ADDR);
  });

  it('computes deterministic CCTP withdrawId commitment', () => {
    const id1 = computeCctpWithdrawId({
      saltHex: keccak256Hex('s1'),
      destinationDomain: 3,
      mintRecipientBytes32: evmAddressToBytes32(TEST_ADDR),
      amountUsdcRaw: 5_000_000n,
      maxFeeUsdcRaw: 25_000n,
      minFinalityThreshold: 1000,
      hookDataHex: '0x636374702d666f72776172640000000000000000000000000000000000000000',
    });
    const id2 = computeCctpWithdrawId({
      saltHex: keccak256Hex('s1'),
      destinationDomain: 3,
      mintRecipientBytes32: evmAddressToBytes32(TEST_ADDR),
      amountUsdcRaw: 5_000_001n,
      maxFeeUsdcRaw: 25_000n,
      minFinalityThreshold: 1000,
      hookDataHex: '0x636374702d666f72776172640000000000000000000000000000000000000000',
    });
    expect(id1).not.toBe(id2);
  });

  it('signs and recovers EIP-712 RotateSigner payloads and encodes rotation calldata', () => {
    const newSigner = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
    const params = {
      chainId: 8453n,
      vaultAddress: '0x1111111111111111111111111111111111111111',
      newSigner,
      newAuthority: newSigner,
      nonce: 0n,
    };
    const sig = signRotateSigner(TEST_PK, params);
    expect(recoverRotateSignerAuthority(sig, params)).toBe(TEST_ADDR);
    expect(encodeRotateSignerCall(newSigner, newSigner)).toMatch(/^0x[0-9a-f]{136}$/);
    expect(encodeRotateSignerBySigCall(newSigner, newSigner, 0n, sig)).toMatch(/^0x[0-9a-f]+$/);
  });

  it('encodes RLP and signs EIP-1559 transactions', () => {
    expect(rlpEncode(new Uint8Array([]))).toEqual(new Uint8Array([0x80]));
    const { rawTx, txHash } = signEip1559Transaction(TEST_PK, {
      chainId: 8453n,
      nonce: 0n,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: 20_000_000n,
      gasLimit: 120_000n,
      to: TEST_ADDR,
      data: '0x',
    });
    expect(rawTx.startsWith('0x02')).toBe(true);
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('fails over across multiple RPC endpoints on 429/5xx without retrying deterministic RPC reverts', async () => {
    const calls: string[] = [];
    const client = new EvmRpcClient(['https://rpc1.test', 'https://rpc2.test'], async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === 'https://rpc1.test') return new Response('rate limited', { status: 429 });
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x10' });
    });

    const nonce = await client.getTransactionCount(TEST_ADDR);
    expect(nonce).toBe(16n);
    expect(calls).toEqual(['https://rpc1.test', 'https://rpc2.test']);

    // Preferred endpoint is now rpc2
    await client.getTransactionCount(TEST_ADDR);
    expect(calls).toEqual(['https://rpc1.test', 'https://rpc2.test', 'https://rpc2.test']);

    // Deterministic execution revert should not retry other endpoints
    let revertHits = 0;
    const revertClient = new EvmRpcClient(['https://a.test', 'https://b.test'], async () => {
      revertHits += 1;
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } });
    });
    await expect(revertClient.call('eth_call', [])).rejects.toThrow(EvmRpcError);
    expect(revertHits).toBe(1);
  });

  it('fails over across multiple RPC endpoints on HTTP 403 and 408', async () => {
    const calls: string[] = [];
    const client = new EvmRpcClient(['https://forbid.test', 'https://timeout.test', 'https://ok.test'], async (input) => {
      const url = String(input);
      calls.push(url);
      if (url === 'https://forbid.test') return new Response('archive token required', { status: 403 });
      if (url === 'https://timeout.test') return new Response('request timeout', { status: 408 });
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x2105' });
    });

    const chainId = await client.call<string>('eth_chainId', []);
    expect(chainId).toBe('0x2105');
    expect(calls).toEqual(['https://forbid.test', 'https://timeout.test', 'https://ok.test']);
  });

  it('fails over on node-level JSON-RPC errors (historical state unavailable, method unsupported, rate limit, timeout) while stopping on deterministic tx/revert errors', async () => {
    const calls: string[] = [];
    const client = new EvmRpcClient(
      [
        'https://pruned.test',
        'https://archive-gated.test',
        'https://unwhitelisted.test',
        'https://html-200.test',
        'https://slow.test',
        'https://healthy.test',
      ],
      async (input) => {
        const url = String(input);
        calls.push(url);
        if (url === 'https://pruned.test') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32000, message: 'historical state 0xabc is not available' },
          });
        }
        if (url === 'https://archive-gated.test') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32602, message: 'Archive requests require a personal token' },
          });
        }
        if (url === 'https://unwhitelisted.test') {
          return Response.json({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32601, message: 'rpc method is not whitelisted' },
          });
        }
        if (url === 'https://html-200.test') {
          return new Response('<html>gateway error</html>', { status: 200 });
        }
        if (url === 'https://slow.test') {
          const err = new Error('The operation timed out');
          err.name = 'TimeoutError';
          throw err;
        }
        return Response.json({ jsonrpc: '2.0', id: 1, result: '0x989680' });
      },
    );

    const result = await client.call<string>('eth_call', [{ to: TEST_ADDR, data: '0x' }, 'safe']);
    expect(result).toBe('0x989680');
    expect(calls).toEqual([
      'https://pruned.test',
      'https://archive-gated.test',
      'https://unwhitelisted.test',
      'https://html-200.test',
      'https://slow.test',
      'https://healthy.test',
    ]);

    // Deterministic nonce/funds errors under -32000 must NOT retry other endpoints
    for (const message of ['nonce too low', 'insufficient funds for gas * price + value', 'execution reverted: bad sig']) {
      let hits = 0;
      const detClient = new EvmRpcClient(['https://n1.test', 'https://n2.test'], async () => {
        hits += 1;
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message } });
      });
      await expect(detClient.call('eth_sendRawTransaction', ['0x02'])).rejects.toThrow(EvmRpcError);
      expect(hits).toBe(1);
    }
  });
});
