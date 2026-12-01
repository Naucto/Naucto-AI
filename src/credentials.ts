import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * The machine's own connection to a Naucto account, made once with `npm run login`: the device
 * flow (RFC 8628), as `codex login --device-auth` does it. The command shows a code, the owner
 * types it on Naucto and approves, and the tokens land in a file only this user can read. The
 * access token lasts an hour; the refresh token is swapped for a new pair whenever it is spent,
 * and the file follows. Revoking the connection in Naucto's settings ends it everywhere.
 */

export interface Tokens {
  access_token: string;
  refresh_token: string;
  /** When the access token stops working, in milliseconds since the epoch. */
  expiresAt: number;
  backend: string;
  clientName: string;
}

interface TokenAnswer { access_token: string; refresh_token: string; expires_in: number }

/** Renewed this long before it expires, so a request never carries a token about to lapse. */
const MARGIN_MS = 60_000;

export const credentialsPath = (): string =>
  process.env.NAUCTO_CREDENTIALS ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'naucto-ai', 'credentials.json');

export async function readTokens(path = credentialsPath()): Promise<Tokens | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as Tokens;
  } catch {
    return null;
  }
}

/** Written to a sibling then renamed, so a crash never leaves half a file, and readable by this user alone. */
export async function writeTokens(tokens: Tokens, path = credentialsPath()): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const next = `${path}.${process.pid}.tmp`;
  await writeFile(next, `${JSON.stringify(tokens, null, 2)}\n`, { mode: 0o600 });
  await chmod(next, 0o600);
  await rename(next, path);
}

async function post(backend: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const result = await fetch(new URL(path, backend), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  return { status: result.status, json: await result.json().catch(() => ({})) as Record<string, unknown> };
}

const tokensOf = (answer: TokenAnswer, backend: string, clientName: string): Tokens => ({
  access_token: answer.access_token,
  refresh_token: answer.refresh_token,
  expiresAt: Date.now() + answer.expires_in * 1000,
  backend,
  clientName,
});

/**
 * Asks for a code, hands it to `show`, and waits for the owner to approve it, as often as the
 * server allows. Answers the tokens; refuses when the owner refused or the code expired.
 */
export async function login(backend: string, clientName: string, show: (code: string, url: string, complete: string) => void, sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))): Promise<Tokens> {
  const started = await post(backend, '/ai/oauth/device', { clientName });
  if (started.status >= 300) throw new Error(`Naucto refused to start (${started.status})`);
  const { device_code, user_code, verification_uri, verification_uri_complete, interval } = started.json as {
    device_code: string; user_code: string; verification_uri: string; verification_uri_complete: string; interval: number;
  };
  show(user_code, verification_uri, verification_uri_complete);
  let wait = Math.max(1, interval) * 1000;
  for (;;) {
    await sleep(wait);
    const polled = await post(backend, '/ai/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code });
    if (polled.status === 200) return tokensOf(polled.json as unknown as TokenAnswer, backend, clientName);
    const error = polled.json.error;
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down') { wait += 5000; continue; }
    if (error === 'access_denied') throw new Error('The connection was refused in Naucto');
    if (error === 'expired_token') throw new Error('The code expired before it was entered: run login again');
    throw new Error(`Naucto refused the connection (${polled.status})`);
  }
}

/**
 * The access token to send now, renewed first when it is about to lapse. One renewal at a time:
 * two requests racing would spend the same refresh token, and the second would be refused.
 */
export class TokenSource {
  private renewing: Promise<string> | null = null;

  constructor(private tokens: Tokens, private readonly path = credentialsPath()) {}

  async access(): Promise<string> {
    if (this.tokens.expiresAt - MARGIN_MS > Date.now()) return this.tokens.access_token;
    this.renewing ??= this.renew().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  private async renew(): Promise<string> {
    const answer = await post(this.tokens.backend, '/ai/oauth/token', { grant_type: 'refresh_token', refresh_token: this.tokens.refresh_token });
    if (answer.status !== 200) throw new Error('This machine is no longer connected to Naucto (revoked or expired): run `npm run login` again');
    this.tokens = tokensOf(answer.json as unknown as TokenAnswer, this.tokens.backend, this.tokens.clientName);
    await writeTokens(this.tokens, this.path);
    return this.tokens.access_token;
  }
}
