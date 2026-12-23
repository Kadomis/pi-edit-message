// The plugin on a session's worker: editing a person's message in the main conversation.
// - prompts indexes the person's messages by timestamp and entry for the page's message rows.
// - edit restores workspace files to that message's checkpoint, forks the conversation just before the message,
//   makes the fork main, and sends the edited words as a fresh person input so work continues from there.
// Needs Configure on the session's agent thing, and makes the new branch the session's main conversation.

import {
	ChordError,
	type Context,
	type Ctx,
	contribute,
	defineFacet,
	type FacetHost,
	forbidden,
	invalid,
	type PiRoamPrincipal,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, conversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	admitBySessionAccess,
	type Conversation,
	type Cursor,
	type EntryId,
	type EntryRecord,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { CheckpointsStore, checkpointsExtension, restoreFiles, serveCheckpoints } from "./checkpoints.ts";
import { type EditChoice, EditMessage, type EditResult, type PromptRow } from "./contract.ts";
import { messages } from "./messages.ts";
import { editMessagePlugin } from "./plugin.ts";

/** The most person messages the transcript index lists. */
const PROMPTS_MAX = 100;

/** Serves `EditMessage` on the session's worker. */
export function serveEditMessage(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		EditMessage,
		({ conversation }, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			const checkpoints = self.get(CheckpointsStore, {});
			const session = self.registry(WorkerRuntime).value.session;

			/** The open harness, its settings known, for the main conversation only. */
			const opened = async (ctx: Context): Promise<OpenHarness> => {
				const open = (await until(harness, (value) => value !== undefined, ctx))!;
				if (open.closing) throw ended();
				await open.ready(ctx);
				const known = await until(settings, (value) => value !== undefined && (value === null || value.known), ctx);
				if (known === undefined || known === null || !known.known) throw ended();
				if (known.ended) throw ended();
				if (known.main !== conversation)
					throw invalid("args", "syzygy.edit-message: only the main conversation can be edited", {
						message: messages.message("mainOnly"),
					});
				return open;
			};

			/** The main conversation on the open harness. */
			const mainConversation = async (open: OpenHarness, ctx: Context): Promise<Conversation> => {
				const old = await open.durable.conversation(conversationId(conversation), ctx);
				if (old === undefined)
					throw invalid("args", "syzygy.edit-message: no such conversation", {
						message: messages.message("noConversation"),
					});
				return old;
			};

			/** Forks the main conversation at `at` (inclusive; `undefined`: empty) and makes the fork main. */
			const branch = async (
				open: OpenHarness,
				old: Conversation,
				at: EntryId | undefined,
				ctx: Context,
			): Promise<{ readonly key: ConversationKey; readonly conversation: Conversation }> => {
				const next =
					at === undefined
						? await open.durable.createConversation({ ownership: { kind: "ownerless" } }, ctx)
						: await old.fork(at, { ownership: { kind: "ownerless" } }, ctx);
				const key = conversationKey(next.id);
				const objects = open.objects;
				if (objects === undefined)
					throw new ChordError({ code: "unavailable", message: "syzygy.edit-message: the session is not ready" });
				const agent = withTicks(objects.agent, "configure");
				if (agent === undefined) throw forbidden("syzygy.edit-message: may not change the main conversation");
				await agent.setMain({ conversation: key }, ctx);
				return { key, conversation: next };
			};

			return {
				prompts: async (_args, ctx): Promise<PromptRow[]> => {
					personOf(ctx);
					const open = await opened(ctx);
					const old = await mainConversation(open, ctx);
					return listPrompts(old, ctx);
				},
				edit: async (choice: EditChoice, ctx): Promise<EditResult> => {
					const principal = personOf(ctx);
					const open = await opened(ctx);
					const old = await mainConversation(open, ctx);
					const last = await chosenPersonEntry(old, choice.entry, ctx);
					if (last === undefined) throw nothingToEdit();
					await old.abort(ctx);
					await restoreFiles(checkpoints, open, session, last.id, ctx);
					const before = await previousEntry(old, last.id, ctx);
					const { key } = await branch(open, old, before?.id, ctx);
					await open.ready(ctx);
					await open.submit(
						key,
						{
							text: choice.text,
							requestId: uuidv7(),
							author: { kind: "person", person: principal.person, name: principal.name },
							whenBusy: "steer",
						},
						ctx,
					);
					return { conversation: key };
				},
			};
		},
		{ admit: admitBySessionAccess(EditMessage) },
	);
}

/** The chosen person's input entry `entry`. */
async function chosenPersonEntry(old: Conversation, entry: number, ctx: Context): Promise<EntryRecord | undefined> {
	const page = await old.entries({ minEntryId: entry as EntryId, maxEntryId: entry as EntryId }, 1, undefined, ctx);
	const found = page.items[0];
	return found !== undefined && inputAuthor(found)?.kind === "person" ? found : undefined;
}

/** The person's messages in the conversation, newest first, indexed by timestamp and entry. */
async function listPrompts(old: Conversation, ctx: Context): Promise<PromptRow[]> {
	const rows: PromptRow[] = [];
	let cursor: Cursor | undefined;
	while (rows.length < PROMPTS_MAX) {
		const page = await old.entries({ order: "descending" }, 100, cursor, ctx);
		for (const entry of page.items) {
			if (inputAuthor(entry)?.kind !== "person") continue;
			const at = timestampOf(entry);
			rows.push({ entry: entry.id, ...(at === undefined ? {} : { at }) });
			if (rows.length >= PROMPTS_MAX) break;
		}
		if (page.next === undefined) break;
		cursor = page.next;
	}
	return rows;
}

/** The entry's model message time in milliseconds, when it has one. */
function timestampOf(entry: EntryRecord): number | undefined {
	const message = entry.model?.[0] as { readonly timestamp?: unknown } | undefined;
	return typeof message?.timestamp === "number" && Number.isFinite(message.timestamp) && message.timestamp >= 0
		? Math.round(message.timestamp)
		: undefined;
}

/** The visible entry just before `id`, if any. */
async function previousEntry(old: Conversation, id: EntryId, ctx: Context): Promise<EntryRecord | undefined> {
	if (id <= 1) return undefined;
	return (await old.entries({ maxEntryId: (id - 1) as EntryId, order: "descending" }, 1, undefined, ctx)).items[0];
}

/** The calling person, refused for anyone else: editing is a person's action. */
function personOf(ctx: Ctx<PiRoamPrincipal>): Extract<PiRoamPrincipal, { readonly kind: "person" }> {
	const principal = ctx.principal;
	if (principal?.kind !== "person") throw forbidden("syzygy.edit-message: only a signed-in person may edit");
	return principal;
}

/** The session's work ended (archived or removed). */
function ended(): ChordError {
	return new ChordError({
		code: "unavailable",
		message: "syzygy.edit-message: the session has ended",
		details: { message: messages.message("ended") },
	});
}

/** No message by a person with that entry. */
function nothingToEdit(): ChordError {
	return invalid("args", "syzygy.edit-message: nothing to edit", {
		message: messages.message("nothingToEdit"),
	});
}

export default defineFacet((host) => {
	serveCheckpoints(host);
	serveEditMessage(host);
	contribute(host, editMessagePlugin.id("checkpoint-hook"), (part) => {
		const runtime = part.registry(WorkerRuntime);
		const store = part.get(CheckpointsStore, {});
		const harness = part.registry(SessionHarness);
		const settings = part.registry(SessionSettings);
		part.contribute(HarnessPlugins, [
			checkpointsExtension({ store, harness, settings, session: runtime.value.session }),
		]);
	});
});
