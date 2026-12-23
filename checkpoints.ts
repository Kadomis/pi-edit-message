// Workspace file checkpoints, like Claude Code's: before a file-editing tool (`write`, `edit`) changes a file, the
// file's current bytes are saved under the person's last message (the checkpoint that turn belongs to). Editing a
// message restores every file edited at or after its checkpoint, newest snapshot first, then forgets those snapshots;
// compaction drops snapshots whose checkpoints left the context window.

import type { Context, FacetHost, PiRoamPrincipal, Reference, RegistryValue, Static } from "@earendil-works/pi-roam/v1";
import { and, arr, bool, eq, gte, int, json, lt, method, obj, query, SessionId, str } from "@earendil-works/pi-roam/v1";
import { type ConversationKey, conversationId, inputAuthor, Location } from "@earendil-works/pi-roam/v1/harness";
import {
	CompactionTask,
	type Cursor,
	defineExtension,
	type EntryId,
	type ExecutionEnv,
	hook,
	type ToolHookCall,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings as SessionSettingsValue } from "@earendil-works/pi-roam/v1/worker/harness";
import { editMessagePlugin } from "./plugin.ts";

/** One file as it was before a checkpoint's first edit: its absolute path, where it lived, whether it existed, and its bytes. */
export const SnapshotRow = obj({
	checkpoint: int({ min: 1 }),
	path: str(),
	location: Location,
	existed: bool(),
	content: str(),
});

/** A saved file state (see `SnapshotRow`). */
export type SnapshotRow = Static<typeof SnapshotRow>;

/** Every saved file state of a session, keyed by its last person message, path and session. */
const FileSnapshots = editMessagePlugin.table("file-snapshots", {
	version: 1,
	columns: {
		session: str<SessionId>(),
		checkpoint: int<EntryId>(),
		path: str(),
		location: json(Location, { version: 1 }),
		existed: bool(),
		content: str(),
	},
	key: ["session", "checkpoint", "path"],
});

/** The worker's checkpoint store: what the tool hook saves and what editing a message restores. */
export const CheckpointsStore = editMessagePlugin.local("checkpoints", {
	version: 1,
	params: {},
	members: {
		/** Saves `path`'s state before the first edit of it in `checkpoint`; later edits in the same checkpoint keep the first. */
		save: method(
			obj({
				session: SessionId,
				checkpoint: int<EntryId>(),
				path: str(),
				location: Location,
				existed: bool(),
				content: str(),
			}),
		),
		/** Whether a snapshot is already saved for `session`, `checkpoint` and `path`. */
		has: method(obj({ session: SessionId, checkpoint: int<EntryId>(), path: str() }), bool()),
		/** The snapshots of `session` at `from` and later, newest checkpoint first. */
		list: method(obj({ session: SessionId, from: int<EntryId>({ min: 1 }) }), arr(SnapshotRow)),
		/** Forgets the snapshots of `session` at `from` and later. */
		clear: method(obj({ session: SessionId, from: int<EntryId>({ min: 1 }) })),
		/** Forgets the snapshots of `session` older than `before` (compacted out of the context window). */
		pruneBelow: method(obj({ session: SessionId, before: int<EntryId>({ min: 1 }) })),
	},
});

/** Serves the checkpoint store on the session's worker. */
export function serveCheckpoints(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(CheckpointsStore, (_params, self) => {
		const table = self.table(FileSnapshots);
		return {
			save: ({ session, checkpoint, path, location, existed, content }, ctx) =>
				self.tx(async (tx) => {
					const key = { session, checkpoint, path };
					if ((await tx.get(table, key)) === undefined) tx.put(table, { ...key, location, existed, content });
					return null;
				}, ctx),
			has: async ({ session, checkpoint, path }, ctx) =>
				(await self.tx((tx) => tx.get(table, { session, checkpoint, path }), ctx)) !== undefined,
			list: ({ session, from }, ctx) =>
				self.tx(async (tx) => {
					const q = query(FileSnapshots)
						.where((row) => and(eq(row.session, session), gte(row.checkpoint, from)))
						.orderBy((row) => row.checkpoint, "desc");
					const rows: SnapshotRow[] = [];
					for await (const row of tx.rows(table, q))
						rows.push({
							checkpoint: row.checkpoint,
							path: row.path,
							location: row.location,
							existed: row.existed,
							content: row.content,
						});
					return rows;
				}, ctx),
			clear: ({ session, from }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(table, (row) => and(eq(row.session, session), gte(row.checkpoint, from)));
					return null;
				}, ctx),
			pruneBelow: ({ session, before }, ctx) =>
				self.tx(async (tx) => {
					tx.deleteWhere(table, (row) => and(eq(row.session, session), lt(row.checkpoint, before)));
					return null;
				}, ctx),
		};
	});
}

/** What the hook needs: the store, the harness and settings registries, and the session's id. */
export type CheckpointSources = {
	readonly store: Reference<typeof CheckpointsStore>;
	readonly harness: RegistryValue<OpenHarness | undefined>;
	readonly settings: RegistryValue<SessionSettingsValue | undefined | null>;
	readonly session: SessionId;
};

/** The always-installed extension whose `beforeTool` saves files before `write` and `edit`. */
export function checkpointsExtension(sources: CheckpointSources) {
	return defineExtension({
		name: editMessagePlugin.id("checkpoints"),
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					// Never block or fail a tool call for a snapshot that cannot be taken.
					try {
						await saveBeforeTool(sources, call, api, context);
					} catch {
						// A missing environment, location or file leaves no snapshot; the tool still runs.
					}
					return undefined;
				},
			}),
			hook(CompactionTask, {
				beforeCompact: async (compaction, api, context) => {
					// A compaction summarizes away everything before `firstKept`: those checkpoints leave the context window
					// with it, so their snapshots go too. Only the main conversation's checkpoints belong to this store.
					try {
						const known = sources.settings.value;
						if (known === undefined || known === null || !known.known) return undefined;
						if (api.conversationId !== conversationId(known.main)) return undefined;
						await sources.store.pruneBelow({ session: sources.session, before: compaction.firstKept }, context);
					} catch {
						// Never hold up or fail a compaction for checkpoint cleanup.
					}
					return undefined;
				},
			}),
		],
	});
}

/** Saves the target file's current state when `call` is a `write` or `edit` with a path. */
async function saveBeforeTool(
	sources: CheckpointSources,
	call: ToolHookCall,
	_api: unknown,
	context: Context,
): Promise<void> {
	if (call.name !== "write" && call.name !== "edit") return;
	const path = call.arguments.path;
	if (typeof path !== "string" || path === "") return;
	const open = sources.harness.value;
	const known = sources.settings.value;
	if (open === undefined || open.closing || known === undefined || known === null || !known.known || known.ended)
		return;
	const checkpoint = await lastPersonCheckpoint(open, known.main, context);
	if (checkpoint === undefined) return;
	const location = await open.location(known.main, context);
	if (location === undefined) return;
	const env = await open.env(location, context);
	if (env === undefined) return;
	const absolute = await env.absolutePath(path, context);
	if (!absolute.ok) return;
	const file = absolute.value;
	// The first edit of a file in a turn is the checkpoint; later edits keep it, so skip re-reading the file.
	if (await sources.store.has({ session: sources.session, checkpoint, path: file }, context)) return;
	const info = await env.fileInfo(file, context);
	let existed = false;
	let content = "";
	if (info.ok) {
		if (info.value.kind !== "file") return;
		const bytes = await env.readBinaryFile(file, context);
		if (!bytes.ok) return;
		existed = true;
		content = Buffer.from(bytes.value).toString("base64");
	} else if (info.error.code !== "not_found") {
		return;
	}
	await sources.store.save({ session: sources.session, checkpoint, path: file, location, existed, content }, context);
}

/** The newest person message in the main conversation's history, the checkpoint a tool call belongs to. */
async function lastPersonCheckpoint(
	open: OpenHarness,
	main: ConversationKey,
	context: Context,
): Promise<EntryId | undefined> {
	const conversation = await open.durable.conversation(conversationId(main), context);
	if (conversation === undefined) return undefined;
	let cursor: Cursor | undefined;
	for (;;) {
		const page = await conversation.entries({ order: "descending" }, 100, cursor, context);
		let newest: EntryId | undefined;
		for (const entry of page.items) {
			if (inputAuthor(entry)?.kind !== "person") continue;
			if (newest === undefined || entry.id > newest) newest = entry.id;
		}
		if (newest !== undefined) return newest;
		if (page.next === undefined) return undefined;
		cursor = page.next;
	}
}

/**
 * Restores every file snapshot of `session` at `from` and later (newest checkpoint first), then forgets those
 * snapshots. A file that did not exist before its checkpoint is removed again.
 */
export async function restoreFiles(
	store: Reference<typeof CheckpointsStore>,
	open: OpenHarness,
	session: SessionId,
	from: EntryId,
	context: Context,
): Promise<void> {
	const rows = await store.list({ session, from }, context);
	if (rows.length === 0) return;
	const envs = new Map<string, ExecutionEnv>();
	for (const row of rows) {
		const key = `${row.location.machine}\u0000${row.location.folder}`;
		if (envs.has(key)) continue;
		const env = await open.env(row.location, context);
		if (env === undefined)
			throw new Error(`syzygy.rewind: no machine at ${row.location.machine} to restore ${row.path}`);
		envs.set(key, env);
	}
	// Different files restore independently; the same file keeps newest-checkpoint-first order.
	const byPath = new Map<string, SnapshotRow[]>();
	for (const row of rows) {
		const group = byPath.get(row.path);
		if (group === undefined) byPath.set(row.path, [row]);
		else group.push(row);
	}
	await Promise.all(
		[...byPath.values()].map(async (group) => {
			for (const row of group) {
				const env = envs.get(`${row.location.machine}\u0000${row.location.folder}`)!;
				if (row.existed) {
					const written = await env.writeFile(row.path, Buffer.from(row.content, "base64"), context);
					if (!written.ok)
						throw new Error(`syzygy.rewind: could not restore ${row.path}: ${written.error.message}`);
				} else {
					const removed = await env.remove(row.path, { force: true }, context);
					if (!removed.ok)
						throw new Error(`syzygy.rewind: could not remove ${row.path}: ${removed.error.message}`);
				}
			}
		}),
	);
	await store.clear({ session, from }, context);
}
