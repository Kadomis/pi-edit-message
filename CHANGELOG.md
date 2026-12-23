# Changelog

## [0.1.0]

- Hover row under every committed user message: day and time, Copy message, and Edit message (pencil).
- Inline editor with Cancel and Edit; editing rolls back to before the message, drops later messages, restores
  workspace files to that checkpoint, and sends the edited words to continue the conversation.
- Workspace file checkpoints saved before `write`/`edit` tool changes; restored and cleared when editing.
- Checkpoints are pruned when compaction removes their messages from the context window, and removed with the session.
