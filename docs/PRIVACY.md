# Privacy and sign-in

What the plugin records and sends, what it removes first, where data is kept, and how signing in is protected. The [README](../README.md#what-is-captured-and-how-to-limit-it) has the short version.

## What is recorded

- Only sessions whose hooks run are recorded. The plugin does not search your disk for old sessions.
- Loom records and uploads session content only after sign-in. The Codex marketplace plugin can save a [local hook approval check](CODEX_APPROVAL.md) before sign-in. This check stays on the machine.
- A session is read from the start of its transcript. If you sign in during a session, or resume an old one later, everything already in that transcript is uploaded.
- Records are uploaded as the agent wrote them: messages, tool calls with full inputs and results, errors, context compaction, exposed reasoning, and record types the plugin does not know. Nothing is sampled or judged for importance.
- Subagent sessions are included when the agent tells the plugin where their transcript is.
- Not included: reasoning the agent hides, events it never exposes, and the contents of attached files or images beyond what the transcript holds.

Records also carry labels:

- whether the session ran in an Orca terminal, chat, worker or bot;
- the `LOOM_HARNESS*` and `LOOM_AGENT_*` variables, if a launcher sets them (see [HOSTS.md](HOSTS.md#environment-variables)).

## What is sent for recall

Each prompt is sent to Loom to look up related memories, together with a key for the project's repository. The key is the host and path of `git remote get-url origin`, in lowercase and without `.git`: both `https://user:token@github.com/acme/app.git?x=1` and `git@github.com:acme/app.git` become `github.com/acme/app`. The user name, password or token, port, query (`?…`) and fragment (`#…`) are never sent, whatever the scheme or its case. No key is sent if the remote is a local path (including `C:repo`) or a `file:` URL, uses a scheme other than `http(s)`, `ssh`, `git` or `ftp(s)`, or has an `@` the plugin can't place, such as a password containing `@` or `/`. No key is sent either if there is no `origin`. A secret written into the path itself, such as `https://host/<token>/repo`, would still be sent, so don't keep one there. The lookup happens even when capture is off, unless recall is off too.

After a turn, the plugin also reports which of the offered memories the agent said it used.

## What is removed

Before a record is stored or uploaded, these are replaced with `[REDACTED]`:

- the plugin's current sign-in credentials, and those replaced in the last 7 days (at most 16);
- values of fields named like `refresh_token`, `access_token` or `client_secret`, when the value looks like a credential;
- `Authorization: Bearer` values;
- the plugin's login links, sign-in callback addresses and their secrets.

This also works inside escaped JSON, and for the plugin's own credentials when they are URL-encoded, or base64-encoded on their own. A credential inside a longer base64 text may not be recognized. Prompts sent for recall and bug reports go through the same step.

**Nothing else is removed.** API keys, passwords, `.env` files and personal data that appear in a session are uploaded with it.

Bug reports also mask common key formats, such as `sk-…`, `ghp_…`, `AKIA…` and JSON Web Tokens. This can't catch every secret, so read the preview before you approve it.

## Where data is kept

Everything local is in `~/.loom/agent-memory/`, or in the folder named by `LOOM_MEMORY_HOME`. Only your user account can open it.

| Data | Kept until |
|---|---|
| Sign-in credentials (`config.json`) | You delete the file |
| Records waiting to upload | Loom confirms them |
| Reading position of each recorded transcript | You delete the folder |
| Prompts used for recall (first 4,000 characters) and the memories offered | You delete the folder |
| The agent's [working board](INTERNALS.md#working-board) | 30 days without use |
| Bug report drafts | 24 hours, removed when the next draft is made |

To delete all of it, quit every agent session and remove the folder. This signs the plugin out, and records that were not uploaded yet are lost. Memories already in Loom are not affected.

## Turning capture off

`"capture": false` in `config.json` stops recording and uploading for every agent that uses this data folder. If you use several folders through `LOOM_MEMORY_HOME`, change the file in each. Waiting records stay on disk. `"recall": false` stops the lookup on each prompt. Change the file while no session is running, because the plugin rewrites it when it renews your sign-in.

Two things to know:

- When capture is turned back on, the plugin continues each recorded transcript where it stopped, so what was written in the meantime is uploaded too. A session that started while capture was off is read from its start if you continue it.
- The plugin follows a recorded transcript for as long as it runs anywhere on the machine. If you turn it off for one project, start a new session there instead of continuing a recorded one.

## How signing in works

The plugin starts a small web server on `127.0.0.1` that all sessions on the machine share. Opening its link sends your browser to Loom, using OAuth with PKCE. Loom sends the browser back to the local server, which checks the account and saves the credentials. The server stops 30 minutes after the link was last shown, and after 2 hours at most.

**Protected against:**

- Other users of the machine. The link contains a random secret stored in a file only you can read.
- Web pages. A visit started by another site is refused, and so is any request that isn't addressed to the local server.
- An agent or tool that reads the link. Only a visit you start in a browser goes on to Loom, so the agent can't sign in for you or choose the account.

**Not protected against:** programs running as your own user. They could start a sign-in, but they could also read the saved credentials directly.

An installation stays with the account that signed in first, and a working sign-in is never replaced. If Loom revokes the sign-in, the plugin shows a new link and keeps the waiting records.

### Signing in from another machine

`cli.js login` prints a one-time direct link. After you sign in with it, the browser fails to load an address starting with `http://127.0.0.1:<port>/callback?`. Within 2 minutes, pass that address to `cli.js login --callback '<address>'`, or paste it to the agent. Don't share the link or the address with anyone else.

### Signing in through the host

If the remote `loom` server is already authenticated in your agent, the agent can hand that sign-in to the plugin: it passes a request from `memory_status` to the remote `connect_collector` tool, and the encrypted answer to the local `complete_connection` tool. Only your machine can decrypt that answer.
