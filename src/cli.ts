import { hostname } from 'node:os';
import { credentialsPath, login, writeTokens } from './credentials.js';

/**
 * `npm run login` connects this machine to a Naucto account: it shows a code to type on Naucto,
 * waits for the approval and keeps the tokens for the local MCP service. `npm run logout` forgets
 * them here (the connection itself is revoked in Naucto's settings).
 */
const [command = 'login', ...rest] = process.argv.slice(2);
const backend = process.env.NAUCTO_BACKEND_URL ?? 'http://localhost:3000';

if (command === 'login') {
  const named = rest.indexOf('--name');
  const clientName = named >= 0 && rest[named + 1] ? rest[named + 1]! : `Naucto MCP on ${hostname()}`;
  const tokens = await login(backend, clientName, (code, url, complete) => {
    process.stdout.write(`\nTo connect "${clientName}" to your Naucto account:\n\n  1. Open ${url}\n  2. Enter the code  ${code}\n\nOr open ${complete}\n\nWaiting for the approval…\n`);
  });
  await writeTokens(tokens);
  process.stdout.write(`\nConnected. The tokens are in ${credentialsPath()} and renew themselves.\n`);
} else if (command === 'logout') {
  const { rm } = await import('node:fs/promises');
  await rm(credentialsPath(), { force: true });
  process.stdout.write('Forgotten on this machine. Revoke the connection in Naucto → Settings → Assistants to end it everywhere.\n');
} else {
  process.stderr.write('Usage: npm run login [-- --name "Codex on my server"] | npm run logout\n');
  process.exitCode = 1;
}
