// The plugin's contract: the remote object the page calls on a session's worker. Data only; the worker serves it and
// the page holds it.
import { arr, int, method, obj, opt, Session, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { editMessagePlugin } from "./plugin.ts";

/** One person message in the transcript: its entry id and, when known, its timestamp. */
export const PromptRow = obj({
	entry: int({ min: 1 }),
	at: opt(int({ min: 0 })),
});

/** A row of the transcript index (see `PromptRow`). */
export type PromptRow = Static<typeof PromptRow>;

/** What `edit` takes: the message to replace and its new words. */
export const EditChoice = obj({ entry: int({ min: 1 }), text: str({ min: 1 }) });

/** What `edit` takes (see `EditChoice`). */
export type EditChoice = Static<typeof EditChoice>;

/** What `edit` answers: the new main conversation the edited message continues in. */
export const EditResult = obj({ conversation: ConversationKey });

/** What `edit` answers (see `EditResult`). */
export type EditResult = Static<typeof EditResult>;

/**
 * A session's main conversation, on its worker: `prompts` indexes the person's messages by timestamp and entry,
 * newest first; `edit` rolls back to just before a message and sends its edited words as a fresh person input. Both
 * need Configure on the session's agent thing (which includes Read), so only an Editor or above may roll the main
 * conversation back.
 */
export const EditMessage = editMessagePlugin.remote("edit-message", {
	version: 1,
	params: { session: SessionId, conversation: ConversationKey },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	state: {},
	methods: {
		prompts: method(obj({}), arr(PromptRow)),
		edit: method(EditChoice, EditResult),
	},
	ticks: {
		configure: { gives: ["prompts", "edit"] },
	},
});
