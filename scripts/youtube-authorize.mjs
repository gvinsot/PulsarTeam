import { createHash, randomBytes } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';

const scopes = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];
const usage =
  'node scripts/youtube-authorize.mjs <Google Desktop client JSON> <new refresh-token file in a private directory>';

async function authorize(clientFile, outputFile) {
  const { installed } = JSON.parse(await readFile(clientFile, 'utf8'));
  if (!installed?.client_id || !installed.client_secret)
    throw new Error('Select the JSON for a Google Desktop app OAuth client.');

  const verifier = randomBytes(48).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const redirect = `http://127.0.0.1:${server.address().port}`;
  let timer;
  try {
    const code = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Google consent timed out.')), 10 * 60_000);
      server.on('request', (req, res) => {
        const callback = URL.canParse(req.url, redirect) ? new URL(req.url, redirect) : null;
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (
          req.method !== 'GET' ||
          !callback ||
          callback.origin !== redirect ||
          req.headers.host !== callback.host ||
          callback.pathname !== '/' ||
          callback.searchParams.get('state') !== state
        ) {
          res.writeHead(400).end('Invalid OAuth callback.');
          return;
        }
        const code = callback.searchParams.get('code');
        if (callback.searchParams.has('error') || !code) {
          res.writeHead(400).end('Google authorization was declined. You can close this page.');
          reject(new Error('Google authorization was declined.'));
          return;
        }
        res.end('Google consent received. Close this page and return to the terminal.');
        resolve(code);
      });
      const params = new URLSearchParams({
        client_id: installed.client_id,
        redirect_uri: redirect,
        response_type: 'code',
        scope: scopes.join(' '),
        access_type: 'offline',
        prompt: 'select_account consent',
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      console.log(
        `Open this URL locally and select the publishing channel:\nhttps://accounts.google.com/o/oauth2/v2/auth?${params}`
      );
    });
    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      body: new URLSearchParams({
        client_id: installed.client_id,
        client_secret: installed.client_secret,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirect,
      }),
    });
    const result = await response.json().catch(() => ({}));
    if (
      !response.ok ||
      typeof result.refresh_token !== 'string' ||
      !result.refresh_token ||
      !scopes.every(
        scope => typeof result.scope === 'string' && result.scope.split(' ').includes(scope)
      )
    ) {
      throw new Error(
        'Google did not grant offline YouTube upload access. Check the consent screen and client configuration.'
      );
    }
    const output = await open(outputFile, 'wx', 0o600);
    try {
      await output.writeFile(result.refresh_token);
    } finally {
      await output.close();
    }
    console.log(
      'Saved the refresh token. Enter it in the YouTube settings for your PulsarTeam board.'
    );
    if (Number.isFinite(result.refresh_token_expires_in))
      console.log(
        `Google granted time-limited access for ${result.refresh_token_expires_in} seconds.`
      );
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
}

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else if (args.length !== 2) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    await authorize(args[0], args[1]);
  } catch (error) {
    // JSON parser errors may quote the client file, so never echo them.
    if (error instanceof SyntaxError) console.error('Invalid Google Desktop client JSON.');
    else if (error.code === 'EEXIST')
      console.error('The output file already exists. Choose a new path.');
    else console.error(error.message);
    process.exitCode = 1;
  }
}
