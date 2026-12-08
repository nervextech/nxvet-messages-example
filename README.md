# NxVET messages example

A small reference app for the [NxVET staff messages API](https://api.nx.vet). It shows how a
program can do what the **Messages** page of app.nx.vet does:

- send a typed or recorded message to a teammate or a staff group. It plays on the Extero badge
  they are checked in on, and lands in their Messages;
- get the messages sent to you, with their audio, the moment they arrive, without polling;
- check in on a badge, or take messages without wearing one;
- let your own AI (Claude Code by default) answer colleagues for you.

![The assistant answering two colleagues](docs/assistant.png)

It is plain Node.js with no dependencies: about 1,300 lines you can read in one sitting and copy
from. Everyone named in this README and in the tests is fictional.

## What you need

- Node.js 20.3 or newer.
- An NxVET organization with a plan, and an API key from
  [app.nx.vet/integrations](https://app.nx.vet/integrations). The key acts as **you**: "my
  messages" are yours, and what it sends is sent in your name.
- For the assistant: [Claude Code](https://claude.com/claude-code) installed and signed in.

## Set up

```bash
git clone https://github.com/nervextech/nxvet-messages-example.git
cd nxvet-messages-example
cp .env.example .env        # then put your key in .env
node bin/nxmsg.mjs whoami
```

```
Alex Rivera at Example Veterinary Hospital
```

## Use it

```bash
node bin/nxmsg.mjs people
node bin/nxmsg.mjs send --to "Maria Lopez" --text "Mrs Chen is in room 2"
node bin/nxmsg.mjs send --to DVMs --audio message.wav
node bin/nxmsg.mjs inbox --unread
node bin/nxmsg.mjs listen --save-audio ./heard
```

![Sending a message and reading the inbox](docs/basics.png)

| Command | What it does |
|---|---|
| `whoami` | Who the key acts as |
| `people` | Who you can send to: people, groups, and who is on a badge now |
| `send --to <name> --text "..."` | Typed text, spoken on their badge (300 characters at most) |
| `send --to <name> --audio file.wav` | A recording: 16-bit mono WAV, half a second to 60 seconds |
| `inbox [--unread]` | Your messages, newest first |
| `audio <id> [-o file.wav]` | Save a message's audio |
| `read <id>... \| --all` | Mark messages as read |
| `listen [--save-audio <dir>]` | Print messages for you as they arrive |
| `wait [--timeout 300]` | Block until a message arrives, print it, exit. For scripts and AI agents |
| `badges` | The clinic's badges and who is checked in on each |
| `check-in --badge <name> [--as <name>]` | Check in on a badge (yourself by default) |
| `check-out --badge <name>` | Check out |
| `presence [on\|off]` | Take messages said on a badge without wearing one |
| `assistant` | Answer messages for you with your own AI |

`--to` takes a full name, a first or last name, a group name or an id. If it fits more than one
person the command stops and lists them: a message never goes to a guess. Add `--json` to any
command for output a program can read.

### Getting messages from a badge when you do not wear one

A colleague who says "Hey Alex, room 2 please" on a badge reaches Alex on the badge Alex is checked
in on. If Alex is on no badge, the badge answers "Alex isn't checked in".

A program has two ways to be reached:

- `check-in --badge "Room 1"`: the message plays on that badge, and is in your Messages;
- `presence on`: for the next 12 hours a message said for you on a badge goes to your Messages
  instead. `listen`, `wait` and `assistant` turn this on while they run.

Messages sent from the Messages page or the API reach you either way.

![Checking in on a badge and turning presence on](docs/badges.png)

Sending from a badge goes through the badge's voice agent. If the voice agent is off for the clinic or for that badge (Device Status), nothing said on it becomes a message; the badge still receives messages.

## Your own AI as a teammate

```bash
node bin/nxmsg.mjs assistant --dry-run    # prints what it would answer, sends nothing
node bin/nxmsg.mjs assistant
```

```
Answering messages for Alex Rivera at Example Veterinary Hospital with Claude Code (claude-opus-5-5).
14:02:11  reply  Sam Patel: "Ask Alex what NPO means." → "NPO means nothing by mouth: no food or
                 water, usually before anesthesia. For how long, check with the veterinarian."
```

Sam asked on a badge. The answer was spoken on Sam's badge about ten seconds later.

How it works: the process holds one event stream open. When a message for you arrives it runs
`claude --print --model claude-opus-5-5` once, with the message as the prompt, and sends the reply
to the person who asked. Claude runs only when there is something to answer.

Tell it about your clinic in a text file and point `ASSISTANT_INSTRUCTIONS` at it (opening hours,
who to ask for what, how you like answers). To use another AI program, set `ASSISTANT_COMMAND` to
anything that reads the prompt on standard input and writes the reply on standard output, for
example `codex exec -`.

For an assistant with its own name ("Hey Assistant, ..."), invite a member for it in your
organization, sign in as that member, and create the key there.

### What it will and will not do

These rules are in the code (`src/assistant.mjs`), not in the prompt, so they hold whatever the AI
writes:

| Rule | Why |
|---|---|
| Answers only messages for you, from someone else, that carry text | Recordings without a transcript and other people's messages are not its business |
| Never answers a message sent by a program (`source: "api"`) | Two assistants cannot answer each other forever |
| Leaves group messages alone unless you pass `--groups` | One question to five people should not get five AI answers |
| Leaves anything older than 10 minutes unread for you | After a restart, an old question gets a person, not a late robot |
| Answers each message once, even after a crash | The reply's id is derived from the message's id and the server refuses a second one |
| 12 replies an hour per person, 60 an hour in all, one AI call at a time | A stuck loop costs a few replies, not a day of badge noise |
| The AI gets no tools, an empty folder, and never your API key | A message is text from someone else; it must not be able to make the AI do things |
| Replies are plain text, 280 characters at most | They are read aloud on a badge |

The default prompt tells the AI it cannot see the clinic's records and must not give drug doses or
make clinical decisions. It is an assistant for quick questions, not a source of medical advice.
Read what it answers for a while before you rely on it.

## Using it from Claude Code, as yourself

Open this folder in Claude Code. `.claude/settings.json` sets the model to Opus 5.5, lets Claude
read your messages without asking each time, and blocks it from reading `.env`. `CLAUDE.md` tells
it how to use `nxmsg`. Then just ask:

> Do I have new messages? … Tell Maria that room 2 is ready. … Keep an eye on my messages and
> tell me when something arrives.

Sending always asks you first, because a message rings a badge someone is wearing. Watching uses
`nxmsg wait`, which blocks on the event stream until a message arrives, so nothing is polled.
`AGENTS.md` holds the same instructions for Codex and other agents.

## How the app talks to the API

Good practice for any client of this API, and where to find it here:

| Practice | Where |
|---|---|
| One event stream per process; never poll the inbox | `src/stream.mjs`, `src/feed.mjs` |
| Resume with `Last-Event-ID` after every disconnect | `src/stream.mjs` |
| List unread once on every connect and on `reset`, so nothing depends on a single notice | `src/feed.mjs` |
| The server ends streams after about 30 minutes: reconnect after a short random pause | `src/stream.mjs` |
| Back off after failures (up to 60 seconds), honour `Retry-After`, stop for good on 401, 402, 403 | `src/stream.mjs`, `src/client.mjs` |
| Fetch one message per notice (`GET …/staff-messages/{id}`), one request at a time | `src/feed.mjs` |
| Give every send a `clientMessageId` and reuse it on every retry, so a retry can never ring a badge twice. A `409` means the first attempt is still running: ask again | `src/client.mjs` |
| Check a recording before uploading it | `src/wav.mjs` |
| A timeout on every request; retry only what is safe to repeat | `src/client.mjs` |
| Fetch who you are and the staff list once, and reuse them | `src/client.mjs` |

The server allows 30 sends a minute per person and answers `429` with `Retry-After` beyond that.

### The calls, with curl

```bash
export KEY=nxvet_sk_... ORG=<your organization id, from /api/auth/me>
API=https://app.nx.vet/api/nxhub/organizations/$ORG

curl -H "Authorization: Bearer $KEY" https://app.nx.vet/api/auth/me
curl -H "Authorization: Bearer $KEY" $API/staff-groups
curl -H "Authorization: Bearer $KEY" "$API/staff-messages?unreadOnly=true"
curl -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
     -d '{"toUserId":"<id>","text":"Room 2 is ready","clientMessageId":"'$(uuidgen)'"}' $API/staff-messages
curl -H "Authorization: Bearer $KEY" -o message.wav $API/staff-messages/<message id>/audio
curl -N -H "Authorization: Bearer $KEY" -H "Accept: text/event-stream" \
     https://app.nx.vet/api/organizations/$ORG/stream
```

The full reference is on [api.nx.vet](https://api.nx.vet).

## Keeping your key safe

- The key lives in `.env`, which git ignores. Do not paste it into chats, tickets or screenshots.
  If it leaks, revoke it on app.nx.vet/integrations and make a new one.
- The app sends the key only to `NXVET_API_URL` (app.nx.vet), and refuses plain `http` to anything
  but your own computer.
- The key acts as you across the NxVET API, not only for messages. Run the app on a computer you
  trust. NxVET can issue a key limited to messages (`staff-messages:read`, `staff-messages:send`):
  ask support.
- Messages can hold names and clinical details. `--save-audio` and `audio` write recordings to your
  disk; delete them when you are done.

## Tests

```bash
npm test
```

73 tests, about 7 seconds, no network: the client, the stream, the assistant's rules and every
command run against a stand-in server in `test/mock-server.mjs`.

The images in this README are real runs of the commands against the tests' stand-in server.

## License

MIT. See `LICENSE`.
