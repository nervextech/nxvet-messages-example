// Try the browser app with no NxVET account: it runs against the tests' stand-in server, with a
// fictional clinic. Colleagues there "hear" what you send and one of them answers.
//
//   npm run demo
import { NxVetClient } from '../src/client.mjs';
import { createGuiServer } from '../gui/server.mjs';
import { openInBrowser } from '../src/cli.mjs';
import { GROUP, KEY, MARIA, ME, startMockServer } from '../test/mock-server.mjs';

const mock = await startMockServer();
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const from = (over) => mock.addMessage({ readByMe: true, ...over });
const mine = (over) => mock.addMessage({ source: 'api', fromUserId: ME, fromName: 'Alex Rivera', fromDeviceName: null, ...over });

from({ createdAt: ago(60 * 26), text: 'Hey Alex, the lab called about Bella. Results are in.' });
mine({ createdAt: ago(60 * 26 - 4), toUserId: MARIA, toName: 'Maria Lopez', text: 'Thanks, I will look now.', recipients: [{ userId: MARIA, name: 'Maria Lopez', state: 'heard' }] });
from({ createdAt: ago(190), toKind: 'group', toGroupId: GROUP, toName: 'DVMs', text: 'Huddle in five, treatment room.' });
from({ createdAt: ago(95), fromUserId: null, fromName: 'Sam Patel', fromDeviceName: 'Treatment', text: 'Ask Alex if room 3 is free for the recheck.' });
mine({ createdAt: ago(93), toUserId: null, toName: 'Sam Patel', text: 'Room 3 is free until two.', recipients: [{ userId: null, name: 'Sam Patel', state: 'missed' }] });
from({ createdAt: ago(40), source: 'portal', fromDeviceName: null, text: null, durationMs: 7200 });
from({ createdAt: ago(6), text: 'Hey Alex, room 2 please', readByMe: false });
from({ createdAt: ago(2), fromUserId: null, fromName: 'Sam Patel', fromDeviceName: 'Treatment', text: 'Mrs Chen is asking how long the wait is.', readByMe: false });

// What you send is "heard" two seconds later, and Maria answers once.
const handled = new Set(mock.state.messages.map((m) => m.id));
let answered = false;
setInterval(() => {
  for (const m of mock.state.messages) {
    if (handled.has(m.id) || m.fromUserId !== ME) continue;
    handled.add(m.id);
    setTimeout(() => {
      for (const r of m.recipients) r.state = 'heard';
      mock.publish('staff_message', { id: m.id, kind: 'delivery' });
    }, 2000);
    if (!answered && m.toUserId === MARIA) {
      answered = true;
      setTimeout(() => handled.add(mock.addMessage({ text: 'Got it, thank you.' }).id), 4500);
    }
  }
}, 300).unref();

const options = { client: new NxVetClient({ apiKey: KEY, baseUrl: mock.url }), log: (line) => console.error(line) };
// The usual port, or any free one when something else already has it.
const gui = await createGuiServer({ ...options, port: Number(process.env.PORT) || 8787 })
  .catch((error) => { if (error?.code !== 'EADDRINUSE') throw error; return createGuiServer({ ...options, port: 0 }); });
console.log(`Demo with a fictional clinic: ${gui.url}`);
console.log('Nothing here reaches NxVET. Ctrl-C stops it.');
if (!process.argv.includes('--no-open')) await openInBrowser(gui.url);
const stop = async () => { await gui.close(); await mock.close(); process.exit(0); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
