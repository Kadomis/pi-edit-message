// Workspace file checkpoints: the tool hook saves a file's bytes under the person's last message, and edit restores
// the file (or removes one that did not exist before) before rolling the conversation back.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type Context, BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type MachineId, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { conversationId, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import {
	builtInPlugin,
	ids,
	owner as machineOwner,
	type PagePerson,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
import { CheckpointsStore, checkpointsExtension } from "../checkpoints.ts";
import { EditMessage, type EditResult } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let t: TestServer;
let h: TestHarness;
let by: PagePerson;
let machineId: MachineId;
let folder: string;
let file: string;
let created: string;

beforeEach(async () => {
	folder = await mkdtemp(join(tmpdir(), "edit-message-checkpoint-"));
	file = join(folder, "a.txt");
	created = join(folder, "new.txt");
	await writeFile(file, "before");
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	const machine = await t.host.root(
		async (ctx) => until((await ctx.get(OneThing, { kind: ThisDevice.name })).thing, (id) => id !== "", ctx),
		context,
	);
	machineId = machine as unknown as MachineId;
	h = await testHarness(
		t,
		{
			plugins: [ROOT, builtInPlugin("environments")],
			settings: "agent thing",
			location: { machine: machineId, folder: ids.folder(folder) },
		},
		context,
	);
	by = await machineOwner(t, context);
});

afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
		await rm(folder, { recursive: true, force: true });
	}
});

/** The newest person message entry in the main conversation. */
async function lastPrompt(): Promise<number> {
	const open = await h.harness(context);
	const conversation = (await open.durable.conversation(conversationId(ROOT_CONVERSATION), context))!;
	const page = await conversation.entries({ order: "descending" }, 20, undefined, context);
	const prompt = page.items.find((entry) => inputAuthor(entry)?.kind === "person");
	assert.ok(prompt !== undefined);
	return prompt.id;
}

/** Calls the checkpoint hook's `beforeTool` as a tool call would. */
async function snapshot(path: string, checkpoint: number): Promise<void> {
	const store = await h.host.get(CheckpointsStore, {}, context);
	const open = await h.harness(context);
	const extension = checkpointsExtension({
		store,
		harness: { value: open } as never,
		settings: { value: { known: true, main: ROOT_CONVERSATION, ended: false } } as never,
		session: h.session,
	});
	const handlers = extension.hooks![0]!.handlers as {
		beforeTool(call: unknown, api: unknown, context: Context): Promise<unknown>;
	};
	await handlers.beforeTool({ name: "write", arguments: { path } }, {}, context);
	// The hook finds the checkpoint itself; `checkpoint` documents which prompt the test made it for.
	assert.ok(checkpoint > 0);
}

/** Calls `edit` on the session's worker, as the machine's owner. */
function edit(entry: number, text: string): Promise<EditResult> {
	return h.host.root(
		async (ctx) => {
			const ref = await ctx.get(EditMessage, { session: h.session, conversation: ROOT_CONVERSATION });
			return ref.edit!({ entry, text }, ctx);
		},
		context,
		{ principal: by },
	);
}

it("prunes checkpoints compacted out of the context window", async () => {
	const store = await h.host.get(CheckpointsStore, {}, context);
	const location = { machine: machineId, folder: ids.folder(folder) };
	for (const checkpoint of [5, 15]) {
		await store.save(
			{
				session: h.session,
				checkpoint: checkpoint as never,
				path: join(folder, `f${checkpoint}.txt`),
				location,
				existed: true,
				content: "",
			},
			context,
		);
	}
	const open = await h.harness(context);
	const extension = checkpointsExtension({
		store,
		harness: { value: open } as never,
		settings: { value: { known: true, main: ROOT_CONVERSATION, ended: false } } as never,
		session: h.session,
	});
	const handlers = extension.hooks!.find(
		(item) => (item.handlers as { beforeCompact?: unknown }).beforeCompact !== undefined,
	)!.handlers as {
		beforeCompact(compaction: unknown, api: unknown, context: Context): Promise<unknown>;
	};
	await handlers.beforeCompact(
		{ firstKept: 10 as never },
		{ conversationId: conversationId(ROOT_CONVERSATION) },
		context,
	);
	const rows = await store.list({ session: h.session, from: 1 as never }, context);
	assert.deepEqual(
		rows.map((row) => row.checkpoint),
		[15],
		"snapshots before the first kept entry are gone; newer ones stay",
	);
});

it("installs the checkpoint tool hook in the session's harness", async () => {
	const plugins = await h.host.registry(HarnessPlugins, context);
	const names = [...plugins.value.values()].map((item) => item.value.name);
	assert.ok(names.includes("syzygy.edit-message.checkpoints"), `hook installed: ${names.join(", ")}`);
});

it("restores an edited file and removes a file created after the checkpoint", async () => {
	h.respond([fauxAssistantMessage([fauxText("Done.")])]);
	await h.ask("Change the files", context);
	const prompt = await lastPrompt();
	await snapshot(file, prompt);
	await snapshot(created, prompt);
	await writeFile(file, "after");
	await writeFile(created, "new");
	h.respond([fauxAssistantMessage([fauxText("Edited.")])]);
	await edit(prompt, "Change the files");
	assert.equal(await readFile(file, "utf8"), "before", "the edited file is back to before the checkpoint");
	await assert.rejects(() => stat(created), "the file created after the checkpoint is gone");
});
