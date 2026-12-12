/**
 * Optional HMAC-SHA256 webhook notifications for deposit syncs and withdrawal finality.
 * Always fire-and-forget: business apps can still rely on monotonic watermarks and idempotent
 * polling even if a webhook delivery fails.
 */
import type { Env } from './env';
import { bytesToHex } from './evm';
import { nowSeconds } from './ids';
import { logError } from './log';

export type WebhookEventType =
  | 'deposit.synced'
  | 'withdrawal.confirmed'
  | 'withdrawal.forward_failed'
  | 'treasury.rebalanced';

const encoder = new TextEncoder();

export async function signWebhookPayload(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${timestamp}.${body}`));
  return `t=${timestamp},v1=${bytesToHex(new Uint8Array(sig), false)}`;
}

export async function emitWebhook(
  env: Env,
  event: WebhookEventType,
  data: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const url = env.WEBHOOK_URL?.trim();
  if (!url) return false;

  const timestamp = nowSeconds();
  const body = JSON.stringify({ event, timestamp, data });
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-BaseVault-Event': event,
    'X-BaseVault-Timestamp': String(timestamp),
  };

  const secret = env.WEBHOOK_SECRET?.trim();
  if (secret) {
    headers['X-BaseVault-Signature'] = await signWebhookPayload(secret, timestamp, body);
  }

  try {
    const res = await fetcher(url, { method: 'POST', headers, body });
    if (!res.ok) {
      logError('webhook_non_2xx', new Error(`HTTP ${res.status}`), { event, url });
      return false;
    }
    return true;
  } catch (error) {
    logError('webhook_delivery_failed', error, { event, url });
    return false;
  }
}
