import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler } from 'express';

/** A hosted server normally sits behind one ingress. Direct connections trust no forwarded hops. */
export function trustedProxyHops(value: string | undefined, hosted: boolean): number {
  // Compose expands an unset variable to the empty string.
  if (!value) return hosted ? 1 : 0;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('NAUCTO_TRUST_PROXY must be a nonnegative integer');
  }
  return Number(value);
}

const bodyErrors = new Map<string, [number, string]>([
  ['entity.parse.failed', [400, 'Invalid JSON']],
  ['request.size.invalid', [400, 'Invalid body length']],
  ['request.aborted', [400, 'Incomplete request body']],
  ['entity.too.large', [413, 'Request body too large']],
  ['parameters.too.many', [413, 'Too many parameters']],
  ['charset.unsupported', [415, 'Unsupported character set']],
  ['encoding.unsupported', [415, 'Unsupported content encoding']],
]);

// Parser errors can contain the entire body, including tokens. Never log or echo the exception.
export const requestBodyError: ErrorRequestHandler = (error, req, res, next) => {
  const failure = bodyErrors.get(error?.type);
  if (!failure || res.headersSent) return next(error);
  const [status, message] = failure;
  const requestId = randomUUID();
  const path = req.path.toLowerCase().replace(/\/$/, '');
  const endpoint = ['/mcp', '/register', '/token', '/authorize', '/revoke'].includes(path) ? path : 'other';
  const contentLength = req.headers['content-length'];
  console.warn(JSON.stringify({
    event: 'request_body_rejected', requestId, endpoint, method: req.method, status, reason: error.type,
    contentLength: contentLength === undefined ? undefined : Number(contentLength),
    receivedBytes: error.received ?? (typeof error.body === 'string' ? Buffer.byteLength(error.body) : undefined),
  }));
  if (req.aborted || res.destroyed) return;
  res.set('X-Request-Id', requestId).status(status);
  if (endpoint === '/mcp') {
    const code = error.type === 'entity.parse.failed' ? -32700 : -32600;
    res.json({ jsonrpc: '2.0', id: null, error: { code, message } });
  } else {
    res.json({ error: 'invalid_request', error_description: message });
  }
};
