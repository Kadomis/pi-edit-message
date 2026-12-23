# Edit Message

Edit a message in a Pi Roam session and continue the conversation from there — like ChatGPT's **Edit message** — with
workspace file checkpoints so the files match the point you go back to.

## Install

In Pi Roam, open **Plugins** (settings) and add this plugin from its GitHub source:

```
git:github.com/Kadomis/pi-edit-message
```

Then make sure **Edit Message** is switched on. If you have cloned the repository locally, you can install the folder
instead (for example `~/Documents/Pi/edit-message`).

Requires Pi Roam 1.10 or newer.

## What it does

Every message you sent gets a small row under its bubble when you hover it: the day and time, a **Copy message**
button, and a pencil (**Edit message**).

Clicking the pencil turns that message into an editable text box with **Cancel** and **Edit** buttons:

- **Cancel** puts the original message back, unchanged.
- **Edit** replaces the message and continues the chat from there:
  1. Workspace files are restored to how they were at that message.
  2. The conversation rolls back to just before that message — the original message and everything after it are gone.
  3. Your edited words are sent as a new message, and the agent answers from there.

The editor grows with its text as you type. Escape cancels; Ctrl/Cmd+Enter sends the edit.

## Workspace file checkpoints

Before the agent's `write` or `edit` tool changes a file, the plugin saves that file's previous contents under the
person's last message. When you edit a message, files changed at or after that point are restored (newest snapshot
first), and files that did not exist yet are removed again. Changes made directly through `bash` are not tracked.

Checkpoints clean themselves up:

- When compaction summarizes old messages out of the context window, their checkpoints are deleted too; checkpoints
  still in the context window stay.
- When a session is deleted, its worker data — including its checkpoints — is deleted with it.

## How the rollback works

Pi Roam's conversation history is append-only, so rolling back is done by forking the main conversation just before
the edited message and making the fork the session's new main conversation. The old conversation stays in storage but
is no longer shown or used.

## Where it appears

The edit row appears on your own messages in a session's main conversation, for people who may configure the
session's agent thing (an Editor, the session's maker, or an admin there). Subagent conversations are refused.

## Development

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
```
