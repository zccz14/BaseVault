export type SerializedError = {
  name: string;
  message: string;
  code?: string | number;
  status?: number;
  stack?: string;
  cause?: SerializedError;
};

const MAX_CAUSE_DEPTH = 5;

export function describeError(error: unknown, depth = 0, seen = new WeakSet<object>()): SerializedError {
  if (depth > MAX_CAUSE_DEPTH) {
    return { name: 'Error', message: '[max cause depth reached]' };
  }
  if (error instanceof Error) {
    if (seen.has(error)) {
      return { name: error.name || 'Error', message: `${error.message} [circular]` };
    }
    seen.add(error);
    const out: SerializedError = {
      name: error.name || 'Error',
      message: error.message || '',
    };
    const extras = error as unknown as Record<string, unknown>;
    if (typeof extras.code === 'string' || typeof extras.code === 'number') out.code = extras.code;
    if (typeof extras.status === 'number') out.status = extras.status;
    if (error.stack) out.stack = error.stack;
    if (error.cause !== undefined) out.cause = describeError(error.cause, depth + 1, seen);
    return out;
  }
  return { name: typeof error, message: String(error) };
}

export function errorSummary(error: unknown): string {
  const parts: string[] = [];
  let cursor: SerializedError | undefined = describeError(error);
  while (cursor) {
    const label = cursor.code !== undefined ? `${cursor.name}[${cursor.code}]` : cursor.name;
    parts.push(cursor.message ? `${label}: ${cursor.message}` : label);
    cursor = cursor.cause;
  }
  return parts.join(' <- ');
}

export function logError(event: string, error: unknown, context: Record<string, unknown> = {}): void {
  const detail = describeError(error);
  console.error({
    level: 'error',
    event,
    message: errorSummary(error),
    ...context,
    error: detail,
  });
}
