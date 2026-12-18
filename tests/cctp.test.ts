import { describe, expect, it } from 'vitest';
import {
  DEPOSIT_RAILS,
  computeCctpFeeBreakdown,
  parseIrisAttestation,
  parseIrisForwardStatus,
} from '../src/cctp';

describe('cctp helpers', () => {
  it('defaults to Standard Transfer (0 bps, threshold 2000) with 20% maxFee buffer', () => {
    const entries = [
      { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 10_000, med: 15_000, high: 20_000 } },
      { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 10_000, med: 15_000, high: 20_000 } },
    ];
    const out = computeCctpFeeBreakdown(entries, 100_000_000_000n); // $100,000
    expect(out.speed).toBe('standard');
    expect(out.minFinalityThreshold).toBe(2000);
    expect(out.protocolFeeBps).toBe(0);
    expect(out.protocolFeeUsdcRaw).toBe(0);
    expect(out.forwardFeeMedUsdcRaw).toBe(15_000);
    expect(out.estimatedCctpFeeUsdcRaw).toBe(15_000);
    // maxFee = ceil((0 + 20000) * 1.2) = 24000
    expect(out.maxFeeUsdcRaw).toBe(24_000);
    expect(out.estimatedSeconds).toBe(900);
  });

  it('computes Fast Transfer + Forwarding fee breakdown when speed="fast" is explicitly requested', () => {
    const out = computeCctpFeeBreakdown(
      [
        { finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 10_000, med: 15_000, high: 20_000 } },
        { finalityThreshold: 2000, minimumFee: 0, forwardFee: { low: 10_000, med: 15_000, high: 20_000 } },
      ],
      100_000_000n, // $100
      'fast',
    );
    expect(out.speed).toBe('fast');
    expect(out.minFinalityThreshold).toBe(1000);
    expect(out.protocolFeeBps).toBe(1.3);
    expect(out.protocolFeeUsdcRaw).toBe(13_000); // 1.3 bps of $100 = $0.013
    expect(out.forwardFeeMedUsdcRaw).toBe(15_000);
    expect(out.estimatedCctpFeeUsdcRaw).toBe(28_000);
    // maxFee = ceil((13000 + 20000) * 1.2) = 39600
    expect(out.maxFeeUsdcRaw).toBe(39_600);
    expect(out.estimatedSeconds).toBe(20);
  });

  it('does not silently fall back from standard to fast when only a fast tier is returned', () => {
    expect(() =>
      computeCctpFeeBreakdown(
        [{ finalityThreshold: 1000, minimumFee: 1.3, forwardFee: { low: 10_000, med: 15_000, high: 20_000 } }],
        100_000_000n,
      ),
    ).toThrow(/Standard Transfer/);
  });

  it('parses Iris forward status and attestation payloads', () => {
    expect(parseIrisForwardStatus({ messages: [] }).forwardState).toBe('PENDING');
    expect(
      parseIrisForwardStatus({
        messages: [{ status: 'complete', forwardState: 'CONFIRMED', forwardTxHash: '0x' + 'aa'.repeat(32) }],
      }),
    ).toEqual({
      indexed: true,
      attestationStatus: 'complete',
      forwardState: 'CONFIRMED',
      forwardTxHash: '0x' + 'aa'.repeat(32),
    });

    expect(parseIrisAttestation({ messages: [{ status: 'pending_confirmations' }] })).toEqual({
      ready: false,
      status: 'pending_confirmations',
    });
    expect(
      parseIrisAttestation({
        messages: [{ status: 'complete', message: '0x1234', attestation: '0xabcd' }],
      }),
    ).toEqual({
      ready: true,
      status: 'complete',
      messageHex: '0x1234',
      attestationHex: '0xabcd',
    });
  });

  it('provides resilient default RPC pools without publicnode 403 endpoints', () => {
    for (const rail of DEPOSIT_RAILS) {
      expect(rail.defaultRpcUrls.length).toBeGreaterThanOrEqual(2);
      for (const url of rail.defaultRpcUrls) {
        expect(url).toMatch(/^https:\/\//);
        expect(url).not.toContain('publicnode.com');
        expect(url).not.toContain('rpc.flashbots.net');
        if (rail.rail === 'arb-usdc') {
          expect(url).not.toContain('arbitrum.drpc.org');
          expect(url).not.toContain('1rpc.io/arb');
        }
      }
    }
  });
});
