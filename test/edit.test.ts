// Editing a message on a real session worker with a faux model: edit drops the message and everything after it,
// restores workspace files to that message's checkpoint, sends the new words as a fresh person input and continues.
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { conversationId, INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import {
	owner as machineOwner,
	type PagePerson,
	ROOT_CONVERSATION,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import type { EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { EditMessage, type EditResult, type PromptRow } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let t: TestServer;
let h: TestHarness;
let by: PagePerson;

beforeEach(async () => {
	t = await testServer({ plugins: [ROOT, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [ROOT], settings: "agent thing" }, context);
	by = await machineOwner(t, context);
});

afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
	}
});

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

/** Calls `prompts` on the session's worker, as the machine's owner. */
function prompts(): Promise<PromptRow[]> {
	return h.host.root(
		async (ctx) => {
			const ref = await ctx.get(EditMessage, { session: h.session, conversation: ROOT_CONVERSATION });
			return ref.prompts!({}, ctx);
		},
		context,
		{ principal: by },
	);
}

/** The assistant texts among `entries`, oldest first. */
function assistantTexts(entries: readonly EntryRecord[]): string[] {
	return [...entries].reverse().flatMap((entry) => {
		if (entry.kind !== "pi.assistant") return [];
		const message = entry.model?.[0] as
			| { readonly content?: readonly { type?: string; text?: string }[] }
			| undefined;
		return [(message?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("")];
	});
}

/** Asks two questions and answers them, answering the two person entries oldest first. */
async function twoExchanges(): Promise<readonly [number, number]> {
	h.respond([fauxAssistantMessage([fauxText("First answer.")])]);
	await h.ask("First", context);
	h.respond([fauxAssistantMessage([fauxText("Second answer.")])]);
	await h.ask("Second", context);
	const open = await h.harness(context);
	const old = (await open.durable.conversation(conversationId(ROOT_CONVERSATION), context))!;
	const page = await old.entries({ order: "descending" }, 20, undefined, context);
	const inputs = page.items.filter((entry) => entry.kind === INPUT_ENTRY).reverse();
	assert.equal(inputs.length, 2);
	return [inputs[0]!.id, inputs[1]!.id];
}

it("lists the person's messages newest first for the transcript index", async () => {
	const [first, second] = await twoExchanges();
	assert.deepEqual(
		(await prompts()).map((row) => row.entry),
		[second, first],
	);
});

it("edits a message: drops it and everything after, sends the new words and continues", async () => {
	const [first, second] = await twoExchanges();
	h.respond([fauxAssistantMessage([fauxText("Edited answer.")])]);
	const result = await edit(first, "First, edited");
	assert.notEqual(result.conversation, ROOT_CONVERSATION);
	const open = await h.harness(context);
	const next = (await open.durable.conversation(conversationId(result.conversation), context))!;
	await next.waitForIdle(context);
	const page = await next.entries({ order: "descending" }, 20, undefined, context);
	assert.deepEqual(assistantTexts(page.items), ["Edited answer."]);
	const inputs = page.items.filter((entry) => entry.kind === INPUT_ENTRY);
	assert.equal(inputs.length, 1);
	const message = inputs[0]!.model?.[0] as { readonly content?: readonly { type?: string; text?: string }[] };
	const said = (message.content ?? []).flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []));
	assert.ok(said.includes("First, edited"), "the edited words were sent");
	assert.ok(!page.items.some((entry) => entry.id === second), "the later exchange is gone");
});
