/**
 * Minimal, zero-SDK EVM cryptography, ABI encoding/decoding, EIP-712 vouchers,
 * EIP-1559 transaction signing, and multi-endpoint failover JSON-RPC client.
 *
 * Uses only `@noble/curves/secp256k1` and `@noble/hashes/sha3`, keeping Worker
 * bundle size and CPU overhead minimal while remaining byte-identical to Solidity.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

const encoder = new TextEncoder();

export function bytesToHex(bytes: Uint8Array, prefix = true): string {
  let out = prefix ? '0x' : '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: ${hex.slice(0, 18)}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function keccak256Hex(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return bytesToHex(keccak_256(bytes));
}

export function isValidEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

export function isValidBytes32(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

/** EIP-55 checksummed EVM address. */
export function checksumAddress(address: string): string {
  if (!isValidEvmAddress(address)) throw new Error(`Invalid EVM address: ${address}`);
  const lower = address.slice(2).toLowerCase();
  const hash = bytesToHex(keccak_256(encoder.encode(lower)), false);
  let out = '0x';
  for (let i = 0; i < 40; i += 1) {
    const ch = lower[i]!;
    out += Number.parseInt(hash[i]!, 16) >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

/**
 * Validate and normalize an EVM address:
 * all-lower / all-upper inputs are EIP-55 checksummed; mixed-case inputs must pass EIP-55 verification.
 */
export function normalizeEvmAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!isValidEvmAddress(trimmed)) return null;
  const body = trimmed.slice(2);
  const checksummed = checksumAddress(trimmed);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && trimmed !== checksummed) {
    return null;
  }
  return checksummed;
}

/** Derive EIP-55 EVM address from a 32-byte secp256k1 private key. */
export function evmAddressFromPrivateKey(privateKeyHex: string): string {
  const priv = hexToBytes(privateKeyHex.trim());
  if (priv.length !== 32) throw new Error('EVM private key must be 32 bytes');
  const uncompressed = secp256k1.getPublicKey(priv, false);
  const hash = keccak_256(uncompressed.subarray(1));
  return checksumAddress(bytesToHex(hash.subarray(12)));
}

/**
 * Deterministically map any application `slotId` (user ID, UUID, email, etc.) to a 32-byte CREATE2 salt.
 * If the caller already passes a `0x`-prefixed 32-byte hex string, use it directly as the salt.
 */
export function slotIdToBytes32(slotId: string): string {
  const trimmed = slotId.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new Error('slotId must be a non-empty string up to 256 characters');
  }
  if (isValidBytes32(trimmed)) {
    return trimmed.toLowerCase();
  }
  return keccak256Hex(`basevault:slot:${trimmed}`);
}

/** Left-pad a 20-byte EVM address into Solidity / CCTP v2 bytes32. */
export function evmAddressToBytes32(address: string): string {
  return bytesToHex(padAddress(address));
}

/**
 * Offline CREATE2 deposit address derivation, byte-identical to `BaseVaultDepositRouter.depositAddress(slot)`:
 *   keccak256(0xff || router(20) || slot(32) || sweeperInitCodeHash(32))[12..32]
 */
export function computeCreate2Address(
  routerAddress: string,
  slotBytes32: string,
  sweeperInitCodeHash: string,
): string {
  if (!isValidEvmAddress(routerAddress)) throw new Error('Invalid routerAddress');
  if (!isValidBytes32(slotBytes32)) throw new Error('Invalid slotBytes32');
  if (!isValidBytes32(sweeperInitCodeHash)) throw new Error('Invalid sweeperInitCodeHash');
  const payload = concatBytes(
    new Uint8Array([0xff]),
    hexToBytes(routerAddress),
    hexToBytes(slotBytes32),
    hexToBytes(sweeperInitCodeHash),
  );
  return checksumAddress(bytesToHex(keccak_256(payload).subarray(12)));
}

// ---------------------------------------------------------------------------
// ABI encoding / decoding
// ---------------------------------------------------------------------------

function padUint256(value: bigint): Uint8Array {
  if (value < 0n || value >= 1n << 256n) throw new Error(`uint256 out of range: ${value}`);
  return hexToBytes(value.toString(16).padStart(64, '0'));
}

function padAddress(address: string): Uint8Array {
  if (!isValidEvmAddress(address)) throw new Error(`Invalid address: ${address}`);
  const out = new Uint8Array(32);
  out.set(hexToBytes(address), 12);
  return out;
}

function padBytes32(hex: string): Uint8Array {
  if (!isValidBytes32(hex)) throw new Error(`Invalid bytes32: ${hex}`);
  return hexToBytes(hex);
}

function selectorOf(signature: string): Uint8Array {
  return keccak_256(encoder.encode(signature)).subarray(0, 4);
}

function encodeDynamicBytes(data: Uint8Array): Uint8Array {
  const paddedLen = Math.ceil(data.length / 32) * 32;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  return concatBytes(padUint256(BigInt(data.length)), padded);
}

const SEL_BALANCE_OF = selectorOf('balanceOf(address)');
const SEL_DEPOSIT_STATE = selectorOf('depositState(bytes32)');
const SEL_USED = selectorOf('used(bytes32)');
const SEL_ROUTED = selectorOf('routed(bytes32)');
const SEL_SWEEP_BATCH = selectorOf('sweepBatch(bytes32[])');
const SEL_WITHDRAW = selectorOf('withdraw(bytes32,address,uint256,bytes)');
const SEL_SWEEP_AND_WITHDRAW = selectorOf('sweepAndWithdraw(bytes32[],bytes32,address,uint256,bytes)');
const SEL_WITHDRAW_VIA_CCTP = selectorOf(
  'withdrawViaCctp(bytes32,uint32,bytes32,uint256,uint256,uint32,bytes,bytes)',
);
const SEL_SWEEP_AND_WITHDRAW_VIA_CCTP = selectorOf(
  'sweepAndWithdrawViaCctp(bytes32[],bytes32,uint32,bytes32,uint256,uint256,uint32,bytes,bytes)',
);
const SEL_RECEIVE_MESSAGE = selectorOf('receiveMessage(bytes,bytes)');
const SEL_SIGNER = selectorOf('signer()');
const SEL_AUTHORITY = selectorOf('authority()');
const SEL_SIGNER_NONCE = selectorOf('signerNonce()');
const SEL_ROTATE_SIGNER = selectorOf('rotateSigner(address,address)');
const SEL_ROTATE_SIGNER_BY_SIG = selectorOf('rotateSignerBySig(address,address,uint256,bytes)');
const CCTP_WITHDRAW_TAG = keccak_256(encoder.encode('BASEVAULT_CCTP_V2_WITHDRAW'));

export type CctpWithdrawCommitment = {
  saltHex: string;
  destinationDomain: number;
  mintRecipientBytes32: string;
  amountUsdcRaw: bigint;
  maxFeeUsdcRaw: bigint;
  minFinalityThreshold: number;
  hookDataHex: string;
};

/**
 * Cross-chain withdrawal commitment hash, byte-identical to `BaseVaultCctpRouter.computeWithdrawId`:
 *   keccak256(abi.encode(CCTP_WITHDRAW_TAG, salt, dstDomain, mintRecipient, amount, maxFee, minFinality, keccak256(hookData)))
 */
export function computeCctpWithdrawId(params: CctpWithdrawCommitment): string {
  const hookHash = keccak_256(hexToBytes(params.hookDataHex));
  const encoded = concatBytes(
    CCTP_WITHDRAW_TAG,
    padBytes32(params.saltHex),
    padUint256(BigInt(params.destinationDomain)),
    padBytes32(params.mintRecipientBytes32),
    padUint256(params.amountUsdcRaw),
    padUint256(params.maxFeeUsdcRaw),
    padUint256(BigInt(params.minFinalityThreshold)),
    hookHash,
  );
  return bytesToHex(keccak_256(encoded));
}

export function encodeBalanceOfCall(account: string): string {
  return bytesToHex(concatBytes(SEL_BALANCE_OF, padAddress(account)));
}

export function encodeDepositStateCall(slotBytes32: string): string {
  return bytesToHex(concatBytes(SEL_DEPOSIT_STATE, padBytes32(slotBytes32)));
}

export function encodeUsedCall(withdrawIdBytes32: string): string {
  return bytesToHex(concatBytes(SEL_USED, padBytes32(withdrawIdBytes32)));
}

export function encodeSignerCall(): string {
  return bytesToHex(SEL_SIGNER);
}

export function encodeAuthorityCall(): string {
  return bytesToHex(SEL_AUTHORITY);
}

export function encodeSignerNonceCall(): string {
  return bytesToHex(SEL_SIGNER_NONCE);
}

export function encodeRotateSignerCall(newSigner: string, newAuthority: string): string {
  return bytesToHex(concatBytes(SEL_ROTATE_SIGNER, padAddress(newSigner), padAddress(newAuthority)));
}

export function encodeRotateSignerBySigCall(
  newSigner: string,
  newAuthority: string,
  nonce: bigint,
  signatureHex: string,
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error(`Rotation signature must be 65 bytes, got ${sig.length}`);
  const paddedSig = new Uint8Array(96);
  paddedSig.set(sig, 0);
  return bytesToHex(
    concatBytes(
      SEL_ROTATE_SIGNER_BY_SIG,
      padAddress(newSigner),
      padAddress(newAuthority),
      padUint256(nonce),
      padUint256(128n),
      padUint256(65n),
      paddedSig,
    ),
  );
}

export function encodeRoutedCall(withdrawIdBytes32: string): string {
  return bytesToHex(concatBytes(SEL_ROUTED, padBytes32(withdrawIdBytes32)));
}

export function encodeSweepBatchCall(slotsBytes32: string[]): string {
  const parts: Uint8Array[] = [
    SEL_SWEEP_BATCH,
    padUint256(32n),
    padUint256(BigInt(slotsBytes32.length)),
  ];
  for (const key of slotsBytes32) parts.push(padBytes32(key));
  return bytesToHex(concatBytes(...parts));
}

export function encodeWithdrawCall(
  withdrawIdBytes32: string,
  recipient: string,
  amountUsdcRaw: bigint,
  signatureHex: string,
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error(`Voucher signature must be 65 bytes, got ${sig.length}`);
  const paddedSig = new Uint8Array(96);
  paddedSig.set(sig, 0);
  return bytesToHex(
    concatBytes(
      SEL_WITHDRAW,
      padBytes32(withdrawIdBytes32),
      padAddress(recipient),
      padUint256(amountUsdcRaw),
      padUint256(128n),
      padUint256(65n),
      paddedSig,
    ),
  );
}

export function encodeSweepAndWithdrawCall(
  slotsBytes32: string[],
  withdrawIdBytes32: string,
  recipient: string,
  amountUsdcRaw: bigint,
  signatureHex: string,
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error(`Voucher signature must be 65 bytes, got ${sig.length}`);
  const paddedSig = new Uint8Array(96);
  paddedSig.set(sig, 0);
  const sigOffset = BigInt(160 + 32 + slotsBytes32.length * 32);
  const parts: Uint8Array[] = [
    SEL_SWEEP_AND_WITHDRAW,
    padUint256(160n),
    padBytes32(withdrawIdBytes32),
    padAddress(recipient),
    padUint256(amountUsdcRaw),
    padUint256(sigOffset),
    padUint256(BigInt(slotsBytes32.length)),
  ];
  for (const key of slotsBytes32) parts.push(padBytes32(key));
  parts.push(padUint256(65n), paddedSig);
  return bytesToHex(concatBytes(...parts));
}

export function encodeWithdrawViaCctpCall(
  params: CctpWithdrawCommitment & { signatureHex: string },
): string {
  const sig = hexToBytes(params.signatureHex);
  if (sig.length !== 65) throw new Error(`Voucher signature must be 65 bytes, got ${sig.length}`);
  const hookEncoded = encodeDynamicBytes(hexToBytes(params.hookDataHex));
  const sigEncoded = encodeDynamicBytes(sig);
  const hookOffset = 256n;
  const sigOffset = hookOffset + BigInt(hookEncoded.length);
  return bytesToHex(
    concatBytes(
      SEL_WITHDRAW_VIA_CCTP,
      padBytes32(params.saltHex),
      padUint256(BigInt(params.destinationDomain)),
      padBytes32(params.mintRecipientBytes32),
      padUint256(params.amountUsdcRaw),
      padUint256(params.maxFeeUsdcRaw),
      padUint256(BigInt(params.minFinalityThreshold)),
      padUint256(hookOffset),
      padUint256(sigOffset),
      hookEncoded,
      sigEncoded,
    ),
  );
}

export function encodeSweepAndWithdrawViaCctpCall(
  slotsBytes32: string[],
  params: CctpWithdrawCommitment & { signatureHex: string },
): string {
  const sig = hexToBytes(params.signatureHex);
  if (sig.length !== 65) throw new Error(`Voucher signature must be 65 bytes, got ${sig.length}`);
  const hookEncoded = encodeDynamicBytes(hexToBytes(params.hookDataHex));
  const sigEncoded = encodeDynamicBytes(sig);
  const slotsOffset = 288n;
  const hookOffset = slotsOffset + BigInt(32 + slotsBytes32.length * 32);
  const sigOffset = hookOffset + BigInt(hookEncoded.length);
  const parts: Uint8Array[] = [
    SEL_SWEEP_AND_WITHDRAW_VIA_CCTP,
    padUint256(slotsOffset),
    padBytes32(params.saltHex),
    padUint256(BigInt(params.destinationDomain)),
    padBytes32(params.mintRecipientBytes32),
    padUint256(params.amountUsdcRaw),
    padUint256(params.maxFeeUsdcRaw),
    padUint256(BigInt(params.minFinalityThreshold)),
    padUint256(hookOffset),
    padUint256(sigOffset),
    padUint256(BigInt(slotsBytes32.length)),
  ];
  for (const key of slotsBytes32) parts.push(padBytes32(key));
  parts.push(hookEncoded, sigEncoded);
  return bytesToHex(concatBytes(...parts));
}

export function encodeReceiveMessageCall(messageHex: string, attestationHex: string): string {
  const messageEncoded = encodeDynamicBytes(hexToBytes(messageHex));
  const attestationEncoded = encodeDynamicBytes(hexToBytes(attestationHex));
  const msgOffset = 64n;
  const attOffset = msgOffset + BigInt(messageEncoded.length);
  return bytesToHex(
    concatBytes(
      SEL_RECEIVE_MESSAGE,
      padUint256(msgOffset),
      padUint256(attOffset),
      messageEncoded,
      attestationEncoded,
    ),
  );
}

export function decodeUint256(hex: string): bigint {
  const bytes = hexToBytes(hex);
  if (bytes.length < 32) throw new Error(`uint256 response too short: ${bytes.length}`);
  return BigInt(bytesToHex(bytes.subarray(0, 32)));
}

export function decodeAddress(hex: string): string {
  const bytes = hexToBytes(hex);
  if (bytes.length < 32) throw new Error(`address response too short: ${bytes.length}`);
  return checksumAddress(bytesToHex(bytes.subarray(12, 32)));
}

export function decodeBool(hex: string): boolean {
  return decodeUint256(hex) !== 0n;
}

export function decodeDepositState(hex: string): { sweptTotal: bigint; unsweptBalance: bigint } {
  const bytes = hexToBytes(hex);
  if (bytes.length < 64) throw new Error(`depositState response too short: ${bytes.length}`);
  return {
    sweptTotal: BigInt(bytesToHex(bytes.subarray(0, 32))),
    unsweptBalance: BigInt(bytesToHex(bytes.subarray(32, 64))),
  };
}

// ---------------------------------------------------------------------------
// EIP-712 Withdrawal Vouchers (byte-identical to BaseVault.sol)
// ---------------------------------------------------------------------------

const DOMAIN_TYPEHASH = keccak_256(
  encoder.encode('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
const NAME_HASH = keccak_256(encoder.encode('BaseVault'));
const VERSION_HASH = keccak_256(encoder.encode('1'));
const WITHDRAW_TYPEHASH = keccak_256(
  encoder.encode('Withdraw(bytes32 withdrawId,address recipient,uint256 amount)'),
);
const ROTATE_SIGNER_TYPEHASH = keccak_256(
  encoder.encode('RotateSigner(address newSigner,address newAuthority,uint256 nonce)'),
);

export function domainSeparator(chainId: bigint, vaultAddress: string): Uint8Array {
  return keccak_256(
    concatBytes(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, padUint256(chainId), padAddress(vaultAddress)),
  );
}

export function hashWithdrawalVoucher(params: {
  chainId: bigint;
  vaultAddress: string;
  withdrawIdHex: string;
  recipient: string;
  amountUsdcRaw: bigint;
}): Uint8Array {
  const structHash = keccak_256(
    concatBytes(
      WITHDRAW_TYPEHASH,
      padBytes32(params.withdrawIdHex),
      padAddress(params.recipient),
      padUint256(params.amountUsdcRaw),
    ),
  );
  const dom = domainSeparator(params.chainId, params.vaultAddress);
  return keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), dom, structHash));
}

export function signWithdrawalVoucher(
  signerPrivateKeyHex: string,
  params: {
    chainId: bigint;
    vaultAddress: string;
    withdrawIdHex: string;
    recipient: string;
    amountUsdcRaw: bigint;
  },
): string {
  const priv = hexToBytes(signerPrivateKeyHex.trim());
  if (priv.length !== 32) throw new Error('WITHDRAW_SIGNER_KEY must be 32-byte hex');
  const digest = hashWithdrawalVoucher(params);
  const recovered = secp256k1.sign(digest, priv, { prehash: false, format: 'recovered', lowS: true });
  const v = recovered[0]! + 27;
  const evmSig = new Uint8Array(65);
  evmSig.set(recovered.subarray(1, 65), 0);
  evmSig[64] = v;
  return bytesToHex(evmSig);
}

export function recoverWithdrawalSigner(
  signatureHex: string,
  params: {
    chainId: bigint;
    vaultAddress: string;
    withdrawIdHex: string;
    recipient: string;
    amountUsdcRaw: bigint;
  },
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error('Voucher signature must be 65 bytes');
  const v = sig[64]!;
  if (v !== 27 && v !== 28) throw new Error(`Invalid recovery v: ${v}`);
  const nobleSig = new Uint8Array(65);
  nobleSig[0] = v - 27;
  nobleSig.set(sig.subarray(0, 64), 1);
  const digest = hashWithdrawalVoucher(params);
  const pubCompressed = secp256k1.recoverPublicKey(nobleSig, digest, { prehash: false });
  const uncompressed = secp256k1.Point.fromBytes(pubCompressed).toBytes(false);
  return checksumAddress(bytesToHex(keccak_256(uncompressed.subarray(1)).subarray(12)));
}

export function hashRotateSigner(params: {
  chainId: bigint;
  vaultAddress: string;
  newSigner: string;
  newAuthority: string;
  nonce: bigint;
}): Uint8Array {
  const structHash = keccak_256(
    concatBytes(
      ROTATE_SIGNER_TYPEHASH,
      padAddress(params.newSigner),
      padAddress(params.newAuthority),
      padUint256(params.nonce),
    ),
  );
  const dom = domainSeparator(params.chainId, params.vaultAddress);
  return keccak_256(concatBytes(new Uint8Array([0x19, 0x01]), dom, structHash));
}

export function signRotateSigner(
  authorityPrivateKeyHex: string,
  params: {
    chainId: bigint;
    vaultAddress: string;
    newSigner: string;
    newAuthority: string;
    nonce: bigint;
  },
): string {
  const priv = hexToBytes(authorityPrivateKeyHex.trim());
  if (priv.length !== 32) throw new Error('Authority private key must be 32-byte hex');
  const digest = hashRotateSigner(params);
  const recovered = secp256k1.sign(digest, priv, { prehash: false, format: 'recovered', lowS: true });
  const v = recovered[0]! + 27;
  const evmSig = new Uint8Array(65);
  evmSig.set(recovered.subarray(1, 65), 0);
  evmSig[64] = v;
  return bytesToHex(evmSig);
}

export function recoverRotateSignerAuthority(
  signatureHex: string,
  params: {
    chainId: bigint;
    vaultAddress: string;
    newSigner: string;
    newAuthority: string;
    nonce: bigint;
  },
): string {
  const sig = hexToBytes(signatureHex);
  if (sig.length !== 65) throw new Error('Rotation signature must be 65 bytes');
  const v = sig[64]!;
  if (v !== 27 && v !== 28) throw new Error(`Invalid recovery v: ${v}`);
  const nobleSig = new Uint8Array(65);
  nobleSig[0] = v - 27;
  nobleSig.set(sig.subarray(0, 64), 1);
  const digest = hashRotateSigner(params);
  const pubCompressed = secp256k1.recoverPublicKey(nobleSig, digest, { prehash: false });
  const uncompressed = secp256k1.Point.fromBytes(pubCompressed).toBytes(false);
  return checksumAddress(bytesToHex(keccak_256(uncompressed.subarray(1)).subarray(12)));
}

// ---------------------------------------------------------------------------
// RLP & EIP-1559 (Type 2) transaction signing
// ---------------------------------------------------------------------------

type RlpItem = Uint8Array | RlpItem[];

function bigintToMinimalBytes(value: bigint): Uint8Array {
  if (value < 0n) throw new Error(`RLP integer cannot be negative: ${value}`);
  if (value === 0n) return new Uint8Array(0);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return hexToBytes(hex);
}

function encodeLength(len: number, offset: number): Uint8Array {
  if (len < 56) return new Uint8Array([len + offset]);
  const lenBytes = bigintToMinimalBytes(BigInt(len));
  return concatBytes(new Uint8Array([offset + 55 + lenBytes.length]), lenBytes);
}

export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return item;
    return concatBytes(encodeLength(item.length, 0x80), item);
  }
  const encoded = concatBytes(...item.map((entry) => rlpEncode(entry)));
  return concatBytes(encodeLength(encoded.length, 0xc0), encoded);
}

export type Eip1559TxInput = {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  to: string;
  value?: bigint;
  data: string;
};

export function signEip1559Transaction(
  privateKeyHex: string,
  tx: Eip1559TxInput,
): { rawTx: string; txHash: string } {
  const priv = hexToBytes(privateKeyHex.trim());
  if (priv.length !== 32) throw new Error('RELAYER_ETH_KEY must be 32-byte hex');
  if (!isValidEvmAddress(tx.to)) throw new Error(`Invalid tx target address: ${tx.to}`);

  const baseFields: RlpItem[] = [
    bigintToMinimalBytes(tx.chainId),
    bigintToMinimalBytes(tx.nonce),
    bigintToMinimalBytes(tx.maxPriorityFeePerGas),
    bigintToMinimalBytes(tx.maxFeePerGas),
    bigintToMinimalBytes(tx.gasLimit),
    hexToBytes(tx.to),
    bigintToMinimalBytes(tx.value ?? 0n),
    hexToBytes(tx.data),
    [],
  ];

  const unsignedPayload = concatBytes(new Uint8Array([0x02]), rlpEncode(baseFields));
  const sigHash = keccak_256(unsignedPayload);
  const recovered = secp256k1.sign(sigHash, priv, { prehash: false, format: 'recovered', lowS: true });
  const yParity = BigInt(recovered[0]!);
  const r = BigInt(bytesToHex(recovered.subarray(1, 33)));
  const s = BigInt(bytesToHex(recovered.subarray(33, 65)));

  const signedPayload = concatBytes(
    new Uint8Array([0x02]),
    rlpEncode([
      ...baseFields,
      bigintToMinimalBytes(yParity),
      bigintToMinimalBytes(r),
      bigintToMinimalBytes(s),
    ]),
  );

  return {
    rawTx: bytesToHex(signedPayload),
    txHash: bytesToHex(keccak_256(signedPayload)),
  };
}

// ---------------------------------------------------------------------------
// Multi-endpoint failover JSON-RPC client
// ---------------------------------------------------------------------------

export type EvmReceipt = {
  transactionHash: string;
  blockNumber: string;
  status: string;
};

export class EvmRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(`RPC error (${code}): ${message}`);
    this.code = code;
  }
}

export class EvmRpcHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`RPC HTTP ${status}`);
    this.name = 'EvmRpcHttpError';
    this.status = status;
  }
}

const DEFAULT_RPC_TIMEOUT_MS = 10_000;

const DETERMINISTIC_EVM_ERROR_RE =
  /execution reverted|\brevert\b|out of gas|insufficient funds|nonce too low|already known|replacement transaction underpriced|intrinsic gas too low|max fee per gas less than block base fee/i;

const NODE_CAPABILITY_PARAM_ERROR_RE =
  /archive|historical|pruned|not available|not supported|block not found|personal token|api key|unregistered|whitelisted/i;

function isRetryableRpcFailure(error: unknown): boolean {
  if (error instanceof EvmRpcHttpError) {
    return (
      error.status === 401 ||
      error.status === 403 ||
      error.status === 408 ||
      error.status === 429 ||
      error.status >= 500
    );
  }
  if (error instanceof EvmRpcError) {
    // Never fail over on deterministic Solidity reverts or transaction/nonce rejections.
    if (error.code === 3 || DETERMINISTIC_EVM_ERROR_RE.test(error.message)) {
      return false;
    }
    // Node/provider-specific JSON-RPC errors (e.g. -32000 historical state not available,
    // -32005/-32011 rate limits, -32601 method not whitelisted, -32603 internal error).
    if (
      (error.code <= -32000 && error.code >= -32099) ||
      error.code === -32601 ||
      error.code === -32603
    ) {
      return true;
    }
    if (error.code === -32602 && NODE_CAPABILITY_PARAM_ERROR_RE.test(error.message)) {
      return true;
    }
    return false;
  }
  if (error instanceof TypeError || error instanceof SyntaxError) {
    return true;
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return false;
}

export class EvmRpcClient {
  private readonly urls: string[];
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;
  private nextId = 1;
  private preferred = 0;

  constructor(url: string | string[], fetcher: typeof fetch = fetch, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const list = (Array.isArray(url) ? url : [url]).map((item) => item.trim()).filter((item) => item.length > 0);
    if (list.length === 0) throw new Error('EvmRpcClient requires at least one RPC URL');
    this.urls = list;
    this.timeoutMs = timeoutMs;
    // Bind global workerd fetch safely by wrapping in an arrow function.
    this.fetcher = (input, init) => fetcher(input, init);
  }

  async call<T>(method: string, params: unknown[]): Promise<T> {
    let lastError: unknown = null;
    for (let attempt = 0; attempt < this.urls.length; attempt += 1) {
      const index = (this.preferred + attempt) % this.urls.length;
      const url = this.urls[index]!;
      const id = this.nextId++;
      try {
        const init: RequestInit = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        };
        if (this.timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
          init.signal = AbortSignal.timeout(this.timeoutMs);
        }
        const response = await this.fetcher(url, init);
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 408 ||
          response.status === 429 ||
          response.status >= 500
        ) {
          throw new EvmRpcHttpError(response.status);
        }
        if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
        const payload = (await response.json()) as {
          result?: T;
          error?: { code?: number; message?: string };
        };
        if (payload.error) {
          throw new EvmRpcError(payload.error.code ?? -1, payload.error.message ?? 'unknown rpc error');
        }
        this.preferred = index;
        return payload.result as T;
      } catch (error) {
        lastError = error;
        if (!isRetryableRpcFailure(error)) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('All RPC endpoints failed');
  }

  async ethCall(to: string, data: string, blockTag: 'safe' | 'latest' | 'finalized' = 'latest'): Promise<string> {
    return this.call<string>('eth_call', [{ to, data }, blockTag]);
  }

  async getDepositState(
    routerAddress: string,
    slotBytes32: string,
    blockTag: 'safe' | 'latest' | 'finalized' = 'safe',
  ): Promise<{ sweptTotal: bigint; unsweptBalance: bigint }> {
    const raw = await this.ethCall(routerAddress, encodeDepositStateCall(slotBytes32), blockTag);
    return decodeDepositState(raw);
  }

  async getErc20Balance(tokenAddress: string, account: string, blockTag: 'safe' | 'latest' = 'latest'): Promise<bigint> {
    const raw = await this.ethCall(tokenAddress, encodeBalanceOfCall(account), blockTag);
    return decodeUint256(raw);
  }

  async getVaultSigner(vaultAddress: string): Promise<string> {
    const raw = await this.ethCall(vaultAddress, encodeSignerCall(), 'latest');
    return decodeAddress(raw);
  }

  async getVaultAuthority(vaultAddress: string): Promise<string> {
    const raw = await this.ethCall(vaultAddress, encodeAuthorityCall(), 'latest');
    return decodeAddress(raw);
  }

  async getVaultSignerNonce(vaultAddress: string): Promise<bigint> {
    const raw = await this.ethCall(vaultAddress, encodeSignerNonceCall(), 'latest');
    return decodeUint256(raw);
  }

  async isWithdrawalUsed(vaultAddress: string, withdrawIdHex: string): Promise<boolean> {
    const raw = await this.ethCall(vaultAddress, encodeUsedCall(withdrawIdHex), 'latest');
    return decodeBool(raw);
  }

  async isCctpWithdrawalRouted(routerAddress: string, withdrawIdHex: string): Promise<boolean> {
    const raw = await this.ethCall(routerAddress, encodeRoutedCall(withdrawIdHex), 'latest');
    return decodeBool(raw);
  }

  async getTransactionCount(address: string, blockTag: 'pending' | 'latest' = 'pending'): Promise<bigint> {
    const hex = await this.call<string>('eth_getTransactionCount', [address, blockTag]);
    return BigInt(hex);
  }

  async getFeeParams(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const [block, priorityHex] = await Promise.all([
      this.call<{ baseFeePerGas?: string } | null>('eth_getBlockByNumber', ['latest', false]),
      this.call<string>('eth_maxPriorityFeePerGas', []).catch(() => '0x5f5e100'),
    ]);
    const baseFee = block?.baseFeePerGas ? BigInt(block.baseFeePerGas) : 100_000_000n;
    const rawPriority = BigInt(priorityHex);
    const maxPriorityFeePerGas = rawPriority > 5_000_000n ? rawPriority : 5_000_000n;
    const maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas;
    return { maxFeePerGas, maxPriorityFeePerGas };
  }

  async estimateGas(from: string, to: string, data: string): Promise<bigint> {
    const hex = await this.call<string>('eth_estimateGas', [{ from, to, data }]);
    return BigInt(hex);
  }

  async sendRawTransaction(rawTx: string): Promise<string> {
    return this.call<string>('eth_sendRawTransaction', [rawTx]);
  }

  async getEthBalance(address: string, blockTag: 'latest' | 'safe' = 'latest'): Promise<bigint> {
    const hex = await this.call<string>('eth_getBalance', [address, blockTag]);
    return BigInt(hex);
  }

  async getTransactionReceipt(txHash: string): Promise<EvmReceipt | null> {
    return this.call<EvmReceipt | null>('eth_getTransactionReceipt', [txHash]);
  }
}
