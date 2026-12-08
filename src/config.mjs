// Where the app reads its settings from: the environment, and a `.env` file next to where it runs.
// The API key is the only secret. It is never printed, never written to disk by this app, and
// never passed on to the AI process that writes replies.
import fs from 'node:fs';
import path from 'node:path';

export class ConfigError extends Error {}

/** Reads KEY=VALUE lines from a file into `env`, without replacing what the shell already set. */
export function loadEnvFile(file = path.resolve('.env'), env = process.env) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1);
    if (env[key] === undefined) env[key] = value;
  }
  return true;
}

const isLoopback = (host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]';

/** The settings every command needs. Throws a ConfigError with what to do when one is missing. */
export function loadConfig(env = process.env) {
  const apiKey = (env.NXVET_API_KEY || '').trim();
  if (!apiKey) {
    throw new ConfigError(
      'NXVET_API_KEY is not set. Create a key on https://app.nx.vet/integrations, then put\n' +
        '  NXVET_API_KEY=nxvet_sk_...\nin a file named .env in this folder (see .env.example).',
    );
  }
  if (!/^nxvet_sk_[A-Za-z0-9_-]{8,}$/.test(apiKey)) {
    throw new ConfigError('NXVET_API_KEY does not look like an NxVET API key (they start with nxvet_sk_).');
  }
  let base;
  try {
    base = new URL(env.NXVET_API_URL || 'https://app.nx.vet');
  } catch {
    throw new ConfigError(`NXVET_API_URL is not a URL: ${env.NXVET_API_URL}`);
  }
  // The key goes out as a bearer header: never over plain HTTP to another machine.
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isLoopback(base.hostname))) {
    throw new ConfigError('NXVET_API_URL must be https (plain http is accepted for localhost only).');
  }
  return { apiKey, baseUrl: base.origin };
}
