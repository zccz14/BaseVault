export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function fail(status: number, code: string, message: string): never {
  throw new HttpError(status, code, message);
}

/** Constant-time string comparison for API keys and webhook signatures. */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** Verify `Authorization: Bearer <API_KEY>`. Fails closed if API_KEY is not configured. */
export function requireApiKey(authHeader: string | undefined, expectedKey: string | undefined): void {
  const configured = expectedKey?.trim() ?? '';
  if (!configured) {
    fail(503, 'api_key_not_configured', 'API_KEY secret is not configured on this BaseVault Worker');
  }
  const raw = authHeader?.trim() ?? '';
  if (!raw.toLowerCase().startsWith('bearer ')) {
    fail(401, 'unauthorized', 'Missing Authorization: Bearer <API_KEY> header');
  }
  const token = raw.slice(7).trim();
  if (!token || !timingSafeEqualStrings(token, configured)) {
    fail(401, 'unauthorized', 'Invalid API key');
  }
}
