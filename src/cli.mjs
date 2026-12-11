// The command line: every command is a thin layer over the client, the feed and the assistant.
import fs from 'node:fs';
import path from 'node:path';
import { ApiError, NxVetClient } from './client.mjs';
import { ConfigError, loadConfig, loadEnvFile } from './config.mjs';
import { MessageFeed } from './feed.mjs';
import { ResolveError, resolveDevice, resolveRecipient } from './resolve.mjs';
import { WavError, checkRecording } from './wav.mjs';
import { Assistant, DEFAULTS, responderCommand, runResponder, systemPrompt, userPrompt } from './assistant.mjs';

export const HELP = `nxmsg: staff messages on NxVET and Extero badges, from the command line.

  nxmsg whoami                               who the API key acts as
  nxmsg people                               who you can send to (people, groups, who is on a badge)
  nxmsg send --to <name> --text "..."        send typed text (spoken on their badge)
  nxmsg send --to <name> --audio message.wav    send a recording (WAV, or Opus .ogg/.opus/.webm, up to 60 s)
  nxmsg inbox [--unread] [--limit 20]        your messages, newest first
  nxmsg audio <message-id> [-o file.wav]     save a message's audio
  nxmsg read <message-id>... | --all         mark messages as read
  nxmsg listen [--save-audio <dir>]          print messages for you as they arrive
  nxmsg wait [--timeout 300] [--peek]        block until a message for you arrives, print it, exit
  nxmsg devices                              the clinic's devices and who is checked in on each
  nxmsg check-in --device <name> [--as <name>]  check in on a device (yourself by default)
  nxmsg check-out --device <name>
  nxmsg presence [on|off] [--minutes 720]    take messages said on a badge without wearing one
  nxmsg assistant [--groups] [--dry-run]     answer messages for you with your own AI (Claude Code)
  nxmsg gui [--port 8787] [--no-open]        the same in your browser: conversations, live updates, recording

listen, wait and assistant turn presence on while they run, so a colleague's "Hey <you>, ..." on a
badge reaches you even though you wear none (--no-presence leaves it alone).
Add --json to any command for machine-readable output.
Settings: NXVET_API_KEY (required), NXVET_API_URL, in the environment or a .env file here.`;

class UsageError extends Error {}

/** `--flag value`, `--flag=value`, `--switch` and positionals. */
export function parseArgs(argv, { booleans = [] } = {}) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { rest.push(...argv.slice(i + 1)); break; }
    if (arg === '-o') { flags.output = argv[++i]; continue; }
    if (!arg.startsWith('--')) { rest.push(arg); continue; }
    const eq = arg.indexOf('=');
    const name = (eq === -1 ? arg.slice(2) : arg.slice(2, eq)).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (eq !== -1) flags[name] = arg.slice(eq + 1);
    else if (booleans.includes(name) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) flags[name] = true;
    else flags[name] = argv[++i];
  }
  return { flags, rest };
}

const BOOLEANS = ['json', 'unread', 'all', 'peek', 'groups', 'dryRun', 'help', 'everyone', 'keepUnread', 'noPresence', 'noOpen'];

const time = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const seconds = (ms) => `${Math.max(1, Math.round(ms / 1000))}s`;

/** One message as a line or two of text. Names and text come from other people: control characters are removed. */
export function formatMessage(m) {
  const safe = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  const from = m.sentByMe ? 'You' : safe(m.fromName) || safe(m.fromDeviceName) || 'A badge';
  const via = m.source === 'device' ? (m.fromDeviceName ? `on ${safe(m.fromDeviceName)}` : 'on a badge') : m.source === 'api' ? 'by a program' : 'from the portal';
  const to = m.toMe && m.toKind !== 'group' ? 'you' : safe(m.toName) || 'someone';
  const body = safe(m.text) || `(recording, ${seconds(m.durationMs)})`;
  const state = m.sentByMe && m.recipients?.length === 1 ? ` · ${m.recipients[0].state}` : '';
  return `${m.unread ? '● ' : '  '}${time(m.createdAt)}  ${from} → ${to}  ${via}${state}\n    ${body}\n    id ${m.id}`;
}

export async function run(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, client: injected = null, signal = null } = {}) {
  const [command, ...tail] = argv;
  const { flags, rest } = parseArgs(tail, { booleans: BOOLEANS });
  const out = (text) => stdout.write(`${text}\n`);
  const json = (value) => out(JSON.stringify(value, null, 2));
  if (!command || command === 'help' || command === '--help' || flags.help) { out(HELP); return 0; }

  try {
    let client = injected;
    if (!client) {
      loadEnvFile(path.resolve('.env'), env);
      client = new NxVetClient(loadConfig(env));
    }
    const need = (value, message) => { if (value === undefined || value === true || value === '') throw new UsageError(message); return value; };

    switch (command) {
      case 'whoami': {
        const me = await client.me();
        const people = (await client.directory()).people || [];
        const name = people.find((p) => p.userId === me.userId)?.name || me.email;
        if (flags.json) json({ ...me, name });
        else out(`${name} at ${me.organizationName}`);
        return 0;
      }
      case 'people': {
        const directory = await client.directory({ maxAgeMs: 0 });
        if (flags.json) { json({ people: directory.people, groups: directory.groups }); return 0; }
        out('People');
        const self = (await client.me()).userId;
        for (const p of directory.people || []) out(`  ${p.name}${p.userId === self ? ' (you)' : ''}${p.role ? ` (${p.role})` : ''}${p.checkedIn ? ' · on a badge' : ''}${p.userId ? '' : ' · check-in name'}`);
        if (directory.groups?.length) {
          out('Groups');
          for (const g of directory.groups) out(`  ${g.name}: ${g.members.map((m) => m.name).join(', ') || 'nobody yet'}`);
        }
        return 0;
      }
      case 'send': {
        const to = need(flags.to, 'Say who it is for: --to <name or group>.');
        if (Boolean(flags.text) === Boolean(flags.audio)) throw new UsageError('Give --text "..." or --audio file.wav (one of them).');
        const me = await client.me();
        const target = resolveRecipient(String(to), await client.directory(), { selfUserId: me.userId });
        const message = { toUserId: target.toUserId, toName: target.toName, toGroupId: target.toGroupId };
        if (flags.audio) {
          const wav = fs.readFileSync(String(flags.audio));
          checkRecording(wav);
          message.wav = wav;
        } else {
          message.text = String(flags.text).trim();
          if (message.text.length > 300) throw new UsageError(`The text is ${message.text.length} characters; 300 at most.`);
        }
        if (typeof flags.id === 'string') message.clientMessageId = flags.id;
        const result = await client.send(message);
        if (flags.json) json(result);
        else out(result.summary);
        return 0;
      }
      case 'inbox': {
        const page = await client.messages({ unreadOnly: Boolean(flags.unread), limit: Number(flags.limit) || 20, everyone: Boolean(flags.everyone) });
        if (flags.json) { json(page); return 0; }
        if (!page.messages.length) out(flags.unread ? 'Nothing unread.' : 'No messages yet.');
        for (const m of page.messages) out(formatMessage(m));
        if (page.unreadCount) out(`\n${page.unreadCount} unread`);
        return 0;
      }
      case 'audio': {
        const id = need(rest[0], 'Give the message id: nxmsg audio <message-id> [-o file.wav].');
        const file = path.resolve(typeof flags.output === 'string' ? flags.output : `message-${id}.wav`);
        fs.writeFileSync(file, await client.audio(id));
        if (flags.json) json({ file });
        else out(`Saved ${file}`);
        return 0;
      }
      case 'read': {
        if (!flags.all && rest.length === 0) throw new UsageError('Give message ids, or --all.');
        const result = await client.markRead(flags.all ? 'all' : rest);
        if (flags.json) json(result);
        else out(result.unreadCount ? `${result.unreadCount} still unread` : 'Nothing unread.');
        return 0;
      }
      case 'devices': {
        const devices = await client.devices();
        const rows = [];
        for (const device of devices) rows.push({ ...device, checkIn: await client.getCheckIn(device.id).catch(() => null) });
        if (flags.json) { json(rows); return 0; }
        if (!rows.length) out('This clinic has no devices yet.');
        for (const d of rows) out(`  ${d.name}  ${d.checkIn ? `· ${d.checkIn.displayName}` : '· nobody checked in'}`);
        return 0;
      }
      case 'check-in':
      case 'check-out': {
        const device = resolveDevice(String(need(flags.device, 'Say which device: --device <name>.')), await client.devices());
        if (command === 'check-out') {
          await client.checkOut(device.id);
          if (flags.json) json({ device: device.name, checkIn: null });
          else out(`Nobody is checked in on ${device.name} now.`);
          return 0;
        }
        const me = await client.me();
        let who = { userId: me.userId };
        if (typeof flags.as === 'string') {
          const target = resolveRecipient(flags.as, await client.directory({ maxAgeMs: 0 }));
          if (target.kind !== 'person') throw new UsageError('A group cannot check in.');
          who = target.toUserId ? { userId: target.toUserId } : { name: target.toName };
        }
        const checkIn = await client.checkIn(device.id, who);
        if (flags.json) json({ device: device.name, checkIn });
        else out(`${checkIn.displayName} is checked in on ${device.name}.`);
        return 0;
      }
      case 'presence': {
        if (rest[0] === 'on') await client.startListening({ minutes: Number(flags.minutes) || undefined });
        else if (rest[0] === 'off') await client.stopListening();
        else if (rest[0]) throw new UsageError('Say on or off (or nothing, to see).');
        const state = await client.listening();
        if (flags.json) json(state);
        else out(state.listening
          ? `You take messages without a badge until ${time(state.expiresAtIso).replace(/\.$/, '')}.`
          : 'You get messages said on a badge only while you are checked in on one.');
        return 0;
      }
      case 'listen':
      case 'wait':
        return await follow(command, { client, flags, out, json, stderr, signal });
      case 'assistant':
        return await assistant({ client, flags, out, stderr, env, signal });
      case 'gui':
        return await gui({ client, flags, out, stderr, signal });
      default:
        throw new UsageError(`Unknown command "${command}". Run nxmsg help.`);
    }
  } catch (error) {
    if (error instanceof UsageError || error instanceof ConfigError || error instanceof ResolveError || error instanceof WavError || error instanceof ApiError) {
      stderr.write(`${error.message}\n`);
      return error instanceof UsageError ? 2 : 1;
    }
    if (error?.code === 'ENOENT') { stderr.write(`File not found: ${error.path}\n`); return 1; }
    throw error;
  }
}

/** Runs until the signal aborts, the feed dies, or `until` resolves. */
function lifetime(feed, signal, stderr) {
  let finish;
  const ended = new Promise((resolve) => { finish = resolve; });
  feed.on('fatal', (error) => { stderr.write(`${error.message}\n`); finish(1); });
  feed.on('error', (error) => stderr.write(`${error.message}\n`));
  const stop = () => finish(0);
  if (signal) signal.addEventListener('abort', stop, { once: true });
  else { process.once('SIGINT', stop); process.once('SIGTERM', stop); }
  return { ended, finish };
}

async function follow(command, { client, flags, out, json, stderr, signal }) {
  const limit = Math.min(Math.max(Number(flags.timeout) || 300, 1), 3600);
  // `wait` is one step of an agent's loop: its presence outlives the command a little and lapses
  // by itself when the loop stops. `listen` holds it while it runs and removes it on the way out.
  const presenceMinutes = flags.noPresence ? null : command === 'wait' ? Math.ceil(limit / 60) + 15 : 60;
  // Presence that was already on belongs to something else (the assistant, the browser app): it is
  // kept alive while this runs, and left on when this stops.
  const presenceWasOn = presenceMinutes ? (await client.listening().catch(() => ({ listening: false }))).listening : false;
  const feed = new MessageFeed({ client, presenceMinutes });
  const { ended, finish } = lifetime(feed, signal, stderr);
  const saveDir = typeof flags.saveAudio === 'string' ? path.resolve(flags.saveAudio) : null;
  if (saveDir) fs.mkdirSync(saveDir, { recursive: true });
  let timer = null;
  const got = [];

  feed.on('message', async (message) => {
    if (command === 'wait') {
      got.push(message);
      // Let the rest of a burst (the unread ones at start-up) arrive, then return them together.
      clearTimeout(timer);
      timer = setTimeout(() => finish(0), 300);
      return;
    }
    if (flags.json) out(JSON.stringify(message));
    else out(formatMessage(message));
    if (saveDir) {
      try {
        const file = path.join(saveDir, `message-${message.id}.wav`);
        fs.writeFileSync(file, await client.audio(message.id));
        if (!flags.json) out(`    audio ${file}`);
      } catch (error) {
        stderr.write(`Could not save the audio of ${message.id}: ${error.message}\n`);
      }
    }
  });

  let deadline = null;
  if (command === 'wait') {
    deadline = setTimeout(() => finish(0), limit * 1000);
  } else if (!flags.json) {
    stderr.write('Listening for messages. Ctrl-C stops.\n');
  }
  await feed.start();
  const code = await ended;
  clearTimeout(deadline);
  clearTimeout(timer);
  feed.stop();
  await feed.idle().catch(() => {});
  if (command === 'listen' && presenceMinutes && !presenceWasOn) await client.stopListening().catch(() => {});
  if (command === 'wait') {
    // A queue-pop for an AI agent's loop: what is returned is marked read unless --peek.
    if (got.length && !flags.peek) await client.markRead(got.map((m) => m.id)).catch(() => {});
    if (flags.json) json(got);
    else if (got.length) for (const m of got) out(formatMessage(m));
    else out('No new messages.');
  }
  return code;
}

async function assistant({ client, flags, out, stderr, env, signal }) {
  const me = await client.me();
  const people = (await client.directory()).people || [];
  const ownerName = people.find((p) => p.userId === me.userId)?.name || me.email;
  let instructions = '';
  const file = typeof flags.instructions === 'string' ? flags.instructions : env.ASSISTANT_INSTRUCTIONS;
  if (file) instructions = fs.readFileSync(path.resolve(file), 'utf8').slice(0, 8000);
  const system = systemPrompt({ ownerName, clinicName: me.organizationName, instructions });
  const command = responderCommand({ env, system });
  const presence = !flags.noPresence && !flags.dryRun;
  const presenceWasOn = presence ? (await client.listening().catch(() => ({ listening: false }))).listening : false;
  const feed = new MessageFeed({ client, presenceMinutes: presence ? 60 : null });
  const stamp = () => new Date().toLocaleTimeString();
  const options = {
    groups: Boolean(flags.groups),
    markRead: !flags.keepUnread,
    timeoutMs: (Number(env.ASSISTANT_TIMEOUT_SECONDS) || DEFAULTS.timeoutMs / 1000) * 1000,
  };
  const bot = new Assistant({
    client,
    feed,
    options,
    respond: (message) => runResponder(command, userPrompt(message), { timeoutMs: options.timeoutMs, env }),
    log: (kind, text) => out(`${stamp()}  ${kind.padEnd(5)}  ${text}`),
  });
  if (flags.dryRun) {
    // Print what would be sent instead of sending it.
    client.send = async ({ text }) => { out(`${stamp()}  (dry run, not sent) ${text}`); return { duplicate: false }; };
    client.markRead = async () => ({});
  }
  const { ended } = lifetime(feed, signal, stderr);
  out(`Answering messages for ${ownerName} at ${me.organizationName} with ${env.ASSISTANT_COMMAND ? command.command : `Claude Code (${env.ASSISTANT_MODEL || DEFAULTS.model})`}.`);
  out('Messages from programs, group messages, recordings without text and anything older than 10 minutes are left alone. Ctrl-C stops.');
  await bot.start();
  const code = await ended;
  bot.stop();
  await bot.idle();
  if (presence && !presenceWasOn) await client.stopListening().catch(() => {});
  out(`Answered ${bot.stats.answered}, left ${bot.stats.skipped}, failed ${bot.stats.failed}.`);
  return code;
}

/** Opens a URL in the person's browser. No shell is involved, and failing to open is not an error. */
export function openInBrowser(url, { platform = process.platform, spawnFn = null } = {}) {
  const [command, args] = platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  return import('node:child_process').then(({ spawn }) => {
    const child = (spawnFn || spawn)(command, args, { stdio: 'ignore', detached: true });
    child.on?.('error', () => {});
    child.unref?.();
  }).catch(() => {});
}

async function gui({ client, flags, out, stderr, signal }) {
  const { createGuiServer } = await import('../gui/server.mjs');
  const me = await client.me(); // fail here, with a clear message, if the key is wrong
  const port = flags.port === undefined ? 8787 : Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be a number from 0 to 65535.');
  let server;
  try {
    server = await createGuiServer({ client, port, log: (line) => stderr.write(`${line}\n`) });
  } catch (error) {
    if (error?.code === 'EADDRINUSE') throw new UsageError(`Port ${port} is in use. Is the app already running? Try --port ${port + 1}.`);
    throw error;
  }
  out(`Messages for ${me.organizationName}: ${server.url}`);
  out('It runs on this computer only, and your API key stays here. Ctrl-C stops it.');
  if (!flags.noOpen) await openInBrowser(server.url);
  await new Promise((resolve) => {
    if (signal) signal.addEventListener('abort', resolve, { once: true });
    else { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); }
  });
  await server.close();
  return 0;
}
