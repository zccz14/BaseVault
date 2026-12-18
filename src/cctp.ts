/**
 * Circle CCTP v2 (+ Forwarding Service) protocol definitions, Iris fee quotes,
 * attestation lookup, and destination mint tracking.
 *
 * Design stance:
 *   - Unified Base liquidity: all funds converge into one immutable BaseVault on Base.
 *   - Native Circle USDC + CCTP v2 only (zero wrapped tokens, zero third-party bridges).
 *   - Zero markup on Circle protocol and forwarding fees: transparent passthrough from Iris.
 */

export const BASE_USDC_RAIL = 'base-usdc';
export const BASE_CCTP_DOMAIN = 6;

export const MAINNET_CCTP_TOKEN_MESSENGER_V2 = '0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d';
export const MAINNET_CCTP_MESSAGE_TRANSMITTER_V2 = '0x81D40F21F12A8F0E3252Bccb954D722d4c464B64';
export const TESTNET_CCTP_TOKEN_MESSENGER_V2 = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
export const TESTNET_CCTP_MESSAGE_TRANSMITTER_V2 = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';

export const DEFAULT_CCTP_IRIS_API_URL = 'https://iris-api.circle.com';
export const TESTNET_CCTP_IRIS_API_URL = 'https://iris-api-sandbox.circle.com';

/**
 * Circle Forwarding Service v0 fixed 32-byte hookData:
 *   "cctp-forward" (12B) + uint32 version=0 (4B) + payloadLength=0 (16B)
 */
export const CCTP_FORWARD_HOOK_DATA =
  '0x636374702d666f72776172640000000000000000000000000000000000000000';
/** Empty hookData for 0-fee self-relayed Standard CCTP withdrawals (BaseVault Relayer calls receiveMessage on destination). */
export const CCTP_SELF_RELAYED_HOOK_DATA = '0x';

export const CCTP_FAST_FINALITY_THRESHOLD = 1000;
export const CCTP_STANDARD_FINALITY_THRESHOLD = 2000;

export type CctpSpeed = 'standard' | 'fast';
export type CctpDelivery = 'relayer' | 'forwarding';
export const DEFAULT_CCTP_SPEED: CctpSpeed = 'standard';

/** Minimum estimated net receive on destination chain after CCTP fees: $0.10 (100,000 raw USDC). */
export const MIN_CCTP_RECEIVE_USDC_RAW = 100_000;

/** 20% headroom on (protocolFee + forwardFee.high) so temporary destination gas spikes never stall forwarding. */
const MAX_FEE_BUFFER_BPS = 12_000n;

export type WithdrawalRailSpec = {
  rail: string;
  name: string;
  shortName: string;
  chainId: number;
  cctpDomain: number;
  usdcAddress: string;
  explorerUrl: string;
  isCctp: boolean;
  estimatedSeconds: number;
};

export const WITHDRAWAL_RAILS: readonly WithdrawalRailSpec[] = [
  {
    rail: BASE_USDC_RAIL,
    name: 'Base',
    shortName: 'Base',
    chainId: 8453,
    cctpDomain: BASE_CCTP_DOMAIN,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorerUrl: 'https://basescan.org',
    isCctp: false,
    estimatedSeconds: 4,
  },
  {
    rail: 'arb-usdc',
    name: 'Arbitrum One',
    shortName: 'Arbitrum',
    chainId: 42161,
    cctpDomain: 3,
    usdcAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    explorerUrl: 'https://arbiscan.io',
    isCctp: true,
    estimatedSeconds: 900,
  },
  {
    rail: 'op-usdc',
    name: 'OP Mainnet',
    shortName: 'OP',
    chainId: 10,
    cctpDomain: 2,
    usdcAddress: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
    explorerUrl: 'https://optimistic.etherscan.io',
    isCctp: true,
    estimatedSeconds: 900,
  },
  {
    rail: 'polygon-usdc',
    name: 'Polygon PoS',
    shortName: 'Polygon',
    chainId: 137,
    cctpDomain: 7,
    usdcAddress: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    explorerUrl: 'https://polygonscan.com',
    isCctp: true,
    estimatedSeconds: 900,
  },
  {
    rail: 'eth-usdc',
    name: 'Ethereum',
    shortName: 'Ethereum',
    chainId: 1,
    cctpDomain: 0,
    usdcAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    explorerUrl: 'https://etherscan.io',
    isCctp: true,
    estimatedSeconds: 900,
  },
  {
    rail: 'avax-usdc',
    name: 'Avalanche C-Chain',
    shortName: 'Avalanche',
    chainId: 43114,
    cctpDomain: 1,
    usdcAddress: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
    explorerUrl: 'https://snowtrace.io',
    isCctp: true,
    estimatedSeconds: 900,
  },
] as const;

const WITHDRAWAL_RAIL_MAP = new Map<string, WithdrawalRailSpec>(WITHDRAWAL_RAILS.map((item) => [item.rail, item]));

export function findWithdrawalRail(rail: string): WithdrawalRailSpec | null {
  return WITHDRAWAL_RAIL_MAP.get(rail) ?? null;
}

export type PublicWithdrawalRail = {
  rail: string;
  name: string;
  short_name: string;
  chain_id: number;
  cctp_domain: number;
  usdc_address: string;
  explorer_url: string;
  is_cctp: boolean;
  enabled: boolean;
  estimated_seconds: number;
};

export function listPublicWithdrawalRails(cfg: {
  enabled: boolean;
  cctpEnabled: boolean;
  chainId: bigint;
  usdcAddress: string;
  explorerUrl: string;
}): PublicWithdrawalRail[] {
  return WITHDRAWAL_RAILS.map((spec) => {
    if (!spec.isCctp) {
      return {
        rail: spec.rail,
        name: spec.name,
        short_name: spec.shortName,
        chain_id: Number(cfg.chainId),
        cctp_domain: spec.cctpDomain,
        usdc_address: cfg.usdcAddress,
        explorer_url: cfg.explorerUrl,
        is_cctp: false,
        enabled: cfg.enabled,
        estimated_seconds: spec.estimatedSeconds,
      };
    }
    return {
      rail: spec.rail,
      name: spec.name,
      short_name: spec.shortName,
      chain_id: spec.chainId,
      cctp_domain: spec.cctpDomain,
      usdc_address: spec.usdcAddress,
      explorer_url: spec.explorerUrl,
      is_cctp: true,
      enabled: cfg.cctpEnabled,
      estimated_seconds: spec.estimatedSeconds,
    };
  });
}

export type DepositRailSpec = {
  rail: string;
  name: string;
  shortName: string;
  chainId: number;
  cctpDomain: number;
  usdcAddress: string;
  explorerUrl: string;
  confirmationTag: 'safe' | 'finalized';
  isBase: boolean;
  defaultRpcUrls: readonly string[];
};

export const DEPOSIT_RAILS: readonly DepositRailSpec[] = [
  {
    rail: BASE_USDC_RAIL,
    name: 'Base',
    shortName: 'Base',
    chainId: 8453,
    cctpDomain: BASE_CCTP_DOMAIN,
    usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorerUrl: 'https://basescan.org',
    confirmationTag: 'safe',
    isBase: true,
    defaultRpcUrls: [
      'https://mainnet.base.org',
      'https://base.gateway.tenderly.co',
      'https://base.drpc.org',
      'https://1rpc.io/base',
    ],
  },
  {
    rail: 'arb-usdc',
    name: 'Arbitrum One',
    shortName: 'Arbitrum',
    chainId: 42161,
    cctpDomain: 3,
    usdcAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    explorerUrl: 'https://arbiscan.io',
    confirmationTag: 'safe',
    isBase: false,
    defaultRpcUrls: [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum.gateway.tenderly.co',
      'https://arb-pokt.nodies.app',
      'https://arbitrum-one.public.blastapi.io',
    ],
  },
  {
    rail: 'op-usdc',
    name: 'OP Mainnet',
    shortName: 'OP',
    chainId: 10,
    cctpDomain: 2,
    usdcAddress: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85',
    explorerUrl: 'https://optimistic.etherscan.io',
    confirmationTag: 'safe',
    isBase: false,
    defaultRpcUrls: [
      'https://mainnet.optimism.io',
      'https://optimism.gateway.tenderly.co',
      'https://optimism.drpc.org',
      'https://1rpc.io/op',
    ],
  },
  {
    rail: 'polygon-usdc',
    name: 'Polygon PoS',
    shortName: 'Polygon',
    chainId: 137,
    cctpDomain: 7,
    usdcAddress: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
    explorerUrl: 'https://polygonscan.com',
    confirmationTag: 'finalized',
    isBase: false,
    defaultRpcUrls: [
      'https://polygon.drpc.org',
      'https://polygon.gateway.tenderly.co',
    ],
  },
  {
    rail: 'eth-usdc',
    name: 'Ethereum',
    shortName: 'Ethereum',
    chainId: 1,
    cctpDomain: 0,
    usdcAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
    explorerUrl: 'https://etherscan.io',
    confirmationTag: 'safe',
    isBase: false,
    defaultRpcUrls: [
      'https://eth.drpc.org',
      'https://mainnet.gateway.tenderly.co',
      'https://eth-pokt.nodies.app',
    ],
  },
  {
    rail: 'avax-usdc',
    name: 'Avalanche C-Chain',
    shortName: 'Avalanche',
    chainId: 43114,
    cctpDomain: 1,
    usdcAddress: '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E',
    explorerUrl: 'https://snowtrace.io',
    confirmationTag: 'finalized',
    isBase: false,
    defaultRpcUrls: [
      'https://api.avax.network/ext/bc/C/rpc',
      'https://avalanche.drpc.org',
      'https://1rpc.io/avax/c',
    ],
  },
] as const;

const DEPOSIT_RAIL_MAP = new Map<string, DepositRailSpec>(DEPOSIT_RAILS.map((item) => [item.rail, item]));

export function findDepositRail(rail: string): DepositRailSpec | null {
  return DEPOSIT_RAIL_MAP.get(rail) ?? null;
}

export type IrisFeeEntry = {
  finalityThreshold: number;
  minimumFee: number;
  forwardFee?: {
    low: number;
    med: number;
    high: number;
  };
};

export type CctpFeeBreakdown = {
  speed: CctpSpeed;
  protocolFeeBps: number;
  protocolFeeUsdcRaw: number;
  forwardFeeMedUsdcRaw: number;
  forwardFeeHighUsdcRaw: number;
  estimatedCctpFeeUsdcRaw: number;
  maxFeeUsdcRaw: number;
  minFinalityThreshold: number;
  estimatedSeconds: number;
};

export function computeCctpFeeBreakdown(
  entries: IrisFeeEntry[],
  burnUsdcRaw: bigint,
  speed: CctpSpeed = DEFAULT_CCTP_SPEED,
): CctpFeeBreakdown {
  if (burnUsdcRaw <= 0n) {
    throw new Error('CCTP burn amount must be greater than 0');
  }
  const chosen =
    speed === 'fast'
      ? entries.find(
          (entry) => entry.finalityThreshold === CCTP_FAST_FINALITY_THRESHOLD && entry.forwardFee !== undefined,
        )
      : entries.find(
          (entry) => entry.finalityThreshold === CCTP_STANDARD_FINALITY_THRESHOLD && entry.forwardFee !== undefined,
        ) ??
        entries.find(
          (entry) => entry.finalityThreshold >= CCTP_STANDARD_FINALITY_THRESHOLD && entry.forwardFee !== undefined,
        );
  if (!chosen || !chosen.forwardFee) {
    throw new Error(
      `Circle Iris returned no ${speed === 'fast' ? 'Fast' : 'Standard'} Transfer Forwarding Service fee tier for this destination`,
    );
  }

  const minFeeBps = Number(chosen.minimumFee);
  const medRawNum = Math.ceil(Number(chosen.forwardFee.med));
  const highRawNum = Math.ceil(Number(chosen.forwardFee.high));
  if (
    !Number.isFinite(minFeeBps) ||
    minFeeBps < 0 ||
    !Number.isSafeInteger(medRawNum) ||
    !Number.isSafeInteger(highRawNum) ||
    medRawNum < 0 ||
    highRawNum < 0
  ) {
    throw new Error('Circle Iris returned invalid fee numbers');
  }

  const bpsScaled = BigInt(Math.round(minFeeBps * 100));
  const protocolFeeRaw = bpsScaled > 0n ? (burnUsdcRaw * bpsScaled + 999_999n) / 1_000_000n : 0n;
  const forwardFeeMedRaw = BigInt(medRawNum);
  const forwardFeeHighRaw = BigInt(highRawNum);
  const estimatedCctpFeeRaw = protocolFeeRaw + forwardFeeMedRaw;
  const baseMaxFeeRaw = protocolFeeRaw + forwardFeeHighRaw;
  const maxFeeRaw = (baseMaxFeeRaw * MAX_FEE_BUFFER_BPS + 9_999n) / 10_000n;

  return {
    speed,
    protocolFeeBps: minFeeBps,
    protocolFeeUsdcRaw: Number(protocolFeeRaw),
    forwardFeeMedUsdcRaw: Number(forwardFeeMedRaw),
    forwardFeeHighUsdcRaw: Number(forwardFeeHighRaw),
    estimatedCctpFeeUsdcRaw: Number(estimatedCctpFeeRaw),
    maxFeeUsdcRaw: Number(maxFeeRaw),
    minFinalityThreshold: chosen.finalityThreshold,
    estimatedSeconds: chosen.finalityThreshold <= CCTP_FAST_FINALITY_THRESHOLD ? 20 : 900,
  };
}

export async function fetchCctpFeeQuote(
  irisApiUrl: string,
  destDomain: number,
  burnUsdcRaw: bigint,
  speed: CctpSpeed = DEFAULT_CCTP_SPEED,
  fetcher: typeof fetch = fetch,
): Promise<CctpFeeBreakdown> {
  const base = irisApiUrl.replace(/\/+$/, '');
  const url = `${base}/v2/burn/USDC/fees/${BASE_CCTP_DOMAIN}/${destDomain}?forward=true`;
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`Circle Iris fee quote failed (HTTP ${res.status})`);
  }
  const entries = (await res.json()) as unknown;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Circle Iris fee quote response was empty');
  }
  return computeCctpFeeBreakdown(entries as IrisFeeEntry[], burnUsdcRaw, speed);
}

export type CctpForwardState = 'PENDING' | 'CONFIRMED' | 'FAILED';

export type CctpForwardStatus = {
  indexed: boolean;
  attestationStatus: string | null;
  forwardState: CctpForwardState;
  forwardTxHash: string | null;
};

export function parseIrisForwardStatus(payload: unknown): CctpForwardStatus {
  const messages = (payload as { messages?: unknown[] } | null)?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { indexed: false, attestationStatus: null, forwardState: 'PENDING', forwardTxHash: null };
  }
  const msg = messages[0] as { status?: unknown; forwardState?: unknown; forwardTxHash?: unknown };
  const attestationStatus = typeof msg.status === 'string' ? msg.status : null;
  const forwardTxHash =
    typeof msg.forwardTxHash === 'string' && /^0[xX][0-9a-fA-F]{64}$/.test(msg.forwardTxHash)
      ? msg.forwardTxHash.toLowerCase()
      : null;
  const rawState = typeof msg.forwardState === 'string' ? msg.forwardState.toUpperCase() : '';

  if (forwardTxHash || rawState === 'CONFIRMED' || rawState === 'SUCCEEDED') {
    return { indexed: true, attestationStatus, forwardState: 'CONFIRMED', forwardTxHash };
  }
  if (rawState === 'FAILED') {
    return { indexed: true, attestationStatus, forwardState: 'FAILED', forwardTxHash: null };
  }
  return { indexed: true, attestationStatus, forwardState: 'PENDING', forwardTxHash: null };
}

export type CctpAttestationResult =
  | { ready: false; status: string | null }
  | { ready: true; status: 'complete'; messageHex: string; attestationHex: string };

export function parseIrisAttestation(payload: unknown): CctpAttestationResult {
  const messages = (payload as { messages?: unknown[] } | null)?.messages;
  if (!Array.isArray(messages) || messages.length === 0) {
    return { ready: false, status: null };
  }
  const msg = messages[0] as { status?: unknown; message?: unknown; attestation?: unknown };
  const status = typeof msg.status === 'string' ? msg.status : null;
  const messageHex =
    typeof msg.message === 'string' && /^0[xX][0-9a-fA-F]+$/.test(msg.message) ? msg.message.toLowerCase() : null;
  const attestationHex =
    typeof msg.attestation === 'string' && /^0[xX][0-9a-fA-F]+$/.test(msg.attestation)
      ? msg.attestation.toLowerCase()
      : null;

  if (status === 'complete' && messageHex && attestationHex) {
    return { ready: true, status: 'complete', messageHex, attestationHex };
  }
  return { ready: false, status };
}

export async function fetchCctpAttestation(
  irisApiUrl: string,
  sourceDomain: number,
  sourceTxHash: string,
  fetcher: typeof fetch = fetch,
): Promise<CctpAttestationResult> {
  const base = irisApiUrl.replace(/\/+$/, '');
  const url = `${base}/v2/messages/${sourceDomain}?transactionHash=${encodeURIComponent(sourceTxHash)}`;
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  // RECOVERY: Iris typically returns 404 for a few seconds after a burn tx lands; treat as pending.
  if (res.status === 404) {
    return { ready: false, status: null };
  }
  if (!res.ok) {
    throw new Error(`Circle Iris attestation query failed (HTTP ${res.status})`);
  }
  return parseIrisAttestation(await res.json());
}

export async function fetchCctpForwardStatus(
  irisApiUrl: string,
  sourceTxHash: string,
  fetcher: typeof fetch = fetch,
): Promise<CctpForwardStatus> {
  const base = irisApiUrl.replace(/\/+$/, '');
  const url = `${base}/v2/messages/${BASE_CCTP_DOMAIN}?transactionHash=${encodeURIComponent(sourceTxHash)}`;
  const res = await fetcher(url, { headers: { Accept: 'application/json' } });
  // RECOVERY: Iris typically returns 404 briefly right after Base burn confirmation.
  if (res.status === 404) {
    return { indexed: false, attestationStatus: null, forwardState: 'PENDING', forwardTxHash: null };
  }
  if (!res.ok) {
    throw new Error(`Circle Iris forward status query failed (HTTP ${res.status})`);
  }
  return parseIrisForwardStatus(await res.json());
}
