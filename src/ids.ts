export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => (b >> 4).toString(16) + (b & 15).toString(16)).join('');
}

function withVersion(bytes: Uint8Array, version: number): void {
  bytes[6] = (bytes[6]! & 0x0f) | (version << 4);
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
}

function formatUuid(bytes: Uint8Array): string {
  const h = hex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Time-ordered UUIDv7: chronological listing walks the primary key directly. */
export function uuidv7(at: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  bytes.set(crypto.getRandomValues(bytes));
  bytes[0] = Math.floor(at / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(at / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(at / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(at / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(at / 2 ** 8) & 0xff;
  bytes[5] = at & 0xff;
  withVersion(bytes, 7);
  return formatUuid(bytes);
}
