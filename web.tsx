// ChatGPT-style message editing for a session's main conversation.
// Every committed user message gets a hover row below its bubble: the day and time, a copy button and an edit
// (pencil) button. Edit turns the message into an editable box with Cancel and Edit buttons; submitting rolls the
// conversation back to before that message, restores workspace files to that checkpoint, and sends the edited
// message as a fresh person input so the work continues from there.

import { Button, IconButton, Tooltip } from "@earendil-works/elanor-react";
import { defineFacet, type SessionId, Translations } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	CheckIcon,
	createPortal,
	EditIcon,
	pageHold,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { EditMessage, type PromptRow } from "./contract.ts";
import styles from "./edit.module.css";
import { messages } from "./messages.ts";

/** A hold reading no state member: the remote contract has none. */
const NO_READ = [] as const;

/** One weekday formatter for every timestamp label. */
const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "long" });

export default defineFacet((_host, self) => {
	pageHold(self, PageActionsHold);
	self.contribute(Translations, messages.translations);
});

/** One user message block the action row is drawn under. */
type Target = {
	readonly key: string;
	readonly block: HTMLElement;
	readonly container: HTMLElement;
	readonly entry: number;
	readonly time?: string;
	readonly text?: string;
};

/** Page-lifetime host: one action host for every session frame on the page. */
function PageActionsHold() {
	const [sessions, setSessions] = useState<readonly string[]>([]);
	useEffect(() => {
		const scan = () => {
			const next = [...document.querySelectorAll("[data-coding-session]")]
				.map((element) => element.getAttribute("data-coding-session"))
				.filter((id): id is string => id !== null && id !== "");
			setSessions((before) =>
				before.length === next.length && before.every((id, i) => id === next[i]) ? before : next,
			);
		};
		scan();
		let frame = 0;
		const observer = new MutationObserver(() => {
			if (frame !== 0) return;
			frame = window.requestAnimationFrame(() => {
				frame = 0;
				scan();
			});
		});
		observer.observe(document.body, { childList: true, subtree: true });
		return () => {
			observer.disconnect();
			if (frame !== 0) window.cancelAnimationFrame(frame);
		};
	}, []);
	return (
		<>
			{sessions.map((id) => (
				<SessionActions key={id} session={id as SessionId} />
			))}
		</>
	);
}

/** One session frame's action host, once its main conversation is known. */
function SessionActions({ session }: { readonly session: SessionId }) {
	const main = useMainConversation(session);
	if (main.kind !== "ready") return null;
	return <MessageActionsHost conversation={main.main} session={session} />;
}

/** What is being edited: its entry, the message block and the starting words. */
type Editing = {
	readonly entry: number;
	readonly block: HTMLElement;
	readonly bubble: HTMLElement | undefined;
	readonly text: string;
};

/** One session frame's host: edit rows under every user message block and the inline editor. */
function MessageActionsHost({
	session,
	conversation,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
}) {
	const hold = useHeld(EditMessage, { session, conversation }, NO_READ);
	const action = useAction();
	const indexAction = useAction();
	const [error, setError] = useState<string | undefined>(undefined);
	const [prompts, setPrompts] = useState<readonly PromptRow[] | undefined>(undefined);
	const [targets, setTargets] = useState<readonly Target[]>([]);
	const [editing, setEditing] = useState<Editing | undefined>(undefined);
	const containers = useRef(
		new Map<
			Element,
			{
				readonly container: HTMLElement;
				readonly id: number;
				info?: HTMLElement;
				time?: string;
				text?: string;
			}
		>(),
	);
	const nextId = useRef(1);
	const missing = useRef(new Set<number>());
	const actions = hold.kind === "ready" ? hold.held.can.configure : undefined;
	const active = actions !== undefined;

	const index = useMemo<ReadonlyMap<number, number>>(
		() => new Map((prompts ?? []).flatMap((row) => (row.at === undefined ? [] : [[row.at, row.entry] as const]))),
		[prompts],
	);
	const loadIndex = async () => {
		if (actions === undefined) return;
		const result = await indexAction.overlap(async (ctx) => actions.prompts({}, ctx));
		if (result.kind !== "done") return;
		setPrompts(result.value);
	};
	const loadIndexRef = useRef(loadIndex);
	loadIndexRef.current = loadIndex;

	// Load the prompt index whenever the session's main conversation is ready, and reload when a block's timestamp is
	// not in it yet (a message just committed).
	useEffect(() => {
		if (active) void loadIndexRef.current();
	}, [active]);

	// After an edit switches main, fade the new transcript back in once it has painted.
	const shownConversation = useRef(conversation);
	useEffect(() => {
		if (shownConversation.current === conversation) return;
		shownConversation.current = conversation;
		fadeIn(session);
	}, [conversation, session]);

	// Find the session frame and keep edit rows under its committed user message blocks.
	useEffect(() => {
		if (!active || actions === undefined) {
			for (const { container } of containers.current.values()) container.remove();
			containers.current.clear();
			setTargets([]);
			return;
		}
		const frame = frameOf(session);
		if (frame === null) return;
		let scheduled = false;
		const scan = () => {
			scheduled = false;
			const found: Target[] = [];
			let unseen = false;
			const seen = new Set<Element>();
			for (const block of frame.querySelectorAll<HTMLElement>("[data-transcript-user]")) {
				const ms = timeOf(block);
				if (ms === undefined) continue;
				const entry = index.get(ms);
				if (entry === undefined) {
					if (!missing.current.has(ms)) {
						missing.current.add(ms);
						unseen = true;
					}
					continue;
				}
				seen.add(block);
				let known = containers.current.get(block);
				if (known === undefined) {
					const container = document.createElement("div");
					container.className = styles.bar ?? "";
					container.dataset.editMessage = "bar";
					container.dataset.kind = "user";
					const id = nextId.current++;
					known = {
						container,
						id,
						time: stampOf(block, ms),
						text: copyTextOf(block),
					};
					containers.current.set(block, known);
					known.info = place(block, container);
				} else if (!known.container.isConnected) {
					if (known.info !== undefined) known.info.style.display = "";
					known.info = place(block, known.container);
				}
				found.push({
					key: `user:${known.id}:${entry}`,
					block,
					container: known.container,
					entry,
					time: known.time,
					text: known.text,
				});
			}
			for (const [block, known] of containers.current) {
				if (seen.has(block) && frame.contains(block)) continue;
				known.container.remove();
				if (known.info !== undefined) known.info.style.display = "";
				containers.current.delete(block);
			}
			found.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
			setTargets((before) => (sameTargets(before, found) ? before : found));
			if (unseen) void loadIndexRef.current();
		};
		let animation = 0;
		const schedule = () => {
			if (scheduled) return;
			scheduled = true;
			animation = window.requestAnimationFrame(() => {
				animation = 0;
				scan();
			});
		};
		scan();
		const observer = new MutationObserver(schedule);
		observer.observe(frame, { childList: true, subtree: true });
		window.addEventListener("resize", schedule);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", schedule);
			if (animation !== 0) window.cancelAnimationFrame(animation);
			for (const { container, info } of containers.current.values()) {
				container.remove();
				if (info !== undefined) info.style.display = "";
			}
			containers.current.clear();
		};
	}, [active, actions, session, index]);

	// Leave edit mode if its block went away (the conversation changed).
	useEffect(() => {
		if (editing === undefined) return;
		if (targets.some((target) => target.entry === editing.entry)) return;
		restoreBubble(editing);
		setEditing(undefined);
	}, [targets, editing]);

	const startEdit = (target: Target) => {
		if (action.pending) return;
		const bubble = bubbleOf(target.block);
		if (bubble !== undefined) bubble.style.display = "none";
		setError(undefined);
		setEditing({ entry: target.entry, block: target.block, bubble, text: target.text ?? "" });
	};
	const cancelEdit = () => {
		if (action.pending) return;
		if (editing !== undefined) restoreBubble(editing);
		setError(undefined);
		setEditing(undefined);
	};
	const submitEdit = async (text: string) => {
		if (editing === undefined || action.pending) return;
		if (text.trim() === "") return;
		setError(undefined);
		const entry = editing.entry;
		const result = await action.run(async (ctx) => {
			if (actions === undefined) return;
			fadeOut(session);
			try {
				await actions.edit({ entry, text }, ctx);
			} catch (failure) {
				fadeIn(session);
				throw failure;
			}
		});
		if (result.kind === "done") {
			restoreBubble(editing);
			setEditing(undefined);
		} else if (result.kind === "failed") setError(result.error);
	};

	if (!active || actions === undefined) return null;
	const busy = action.pending;
	return (
		<>
			{targets.map((target) =>
				createPortal(
					editing?.entry === target.entry ? (
						<EditBox
							busy={busy}
							error={error}
							initial={editing.text}
							onCancel={cancelEdit}
							onSubmit={submitEdit}
						/>
					) : (
						<MessageBar onEdit={() => startEdit(target)} text={target.text} time={target.time} />
					),
					target.container,
					target.key,
				),
			)}
		</>
	);
}

/** The action row under one user message block: the day and time, then Copy and Edit. */
function MessageBar(props: { readonly onEdit: () => void; readonly text?: string; readonly time?: string }) {
	const { t } = useMessages(messages);
	const { onEdit, text, time } = props;
	const [copied, setCopied] = useState(false);
	const timer = useRef<number | undefined>(undefined);
	useEffect(() => () => window.clearTimeout(timer.current), []);
	const copy = () => {
		if (text === undefined || text === "") return;
		void navigator.clipboard?.writeText(text).then(() => {
			setCopied(true);
			window.clearTimeout(timer.current);
			timer.current = window.setTimeout(() => setCopied(false), 1600);
		});
	};
	return (
		<>
			<span className={styles.time}>{time}</span>
			<span className={styles.actions}>
				<BarButton
					hint={copied ? t("copied") : t("copyMessage")}
					icon={copied ? <CheckIcon /> : <CopyIcon />}
					label={copied ? t("copied") : t("copyMessage")}
					mark="copy"
					onPress={copy}
				/>
				<BarButton
					hint={t("editMessage")}
					icon={<EditIcon />}
					label={t("editMessage")}
					mark="edit"
					onPress={onEdit}
				/>
			</span>
		</>
	);
}

/** The inline editor replacing a user message bubble: a text box with Cancel and Edit buttons. */
function EditBox(props: {
	readonly busy: boolean;
	readonly error: string | undefined;
	readonly initial: string;
	readonly onCancel: () => void;
	readonly onSubmit: (text: string) => Promise<void>;
}) {
	const { t } = useMessages(messages);
	const { busy, error, initial, onCancel, onSubmit } = props;
	const [text, setText] = useState(initial);
	const input = useRef<HTMLTextAreaElement | null>(null);
	useEffect(() => {
		const element = input.current;
		if (element === null) return;
		element.focus();
		element.setSelectionRange(element.value.length, element.value.length);
	}, []);
	// Grow with the content instead of keeping a fixed height.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure whenever the text changes.
	useEffect(() => {
		const element = input.current;
		if (element === null) return;
		element.style.height = "auto";
		element.style.height = `${element.scrollHeight}px`;
	}, [text]);
	const empty = text.trim() === "";
	return (
		<div className={styles.editor} data-edit-message-editor="">
			<textarea
				aria-label={t("editMessage")}
				className={styles.editorInput}
				data-edit-message-input=""
				disabled={busy}
				onChange={(event) => setText(event.currentTarget.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && !busy) {
						event.preventDefault();
						onCancel();
					} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !busy && !empty) {
						event.preventDefault();
						void onSubmit(text);
					}
				}}
				ref={input}
				rows={1}
				value={text}
			/>
			{error === undefined ? null : (
				<p className={styles.editorError} role="alert">
					{error}
				</p>
			)}
			<div className={styles.editorButtons}>
				<p className={styles.editorNote}>{t("editNote")}</p>
				<Button disabled={busy} hierarchy="secondary" onClick={onCancel}>
					{t("cancel")}
				</Button>
				<Button disabled={empty} hierarchy="primary" onClick={() => void onSubmit(text)} pending={busy}>
					{t("edit")}
				</Button>
			</div>
		</div>
	);
}

/** A copy glyph matching Pi's own copy button. */
function CopyIcon() {
	return (
		<svg
			aria-hidden="true"
			fill="currentColor"
			focusable="false"
			height="20"
			viewBox="0 -960 960 960"
			width="20"
			xmlns="http://www.w3.org/2000/svg"
		>
			<path d="M360-240q-29.7 0-50.85-21.15Q288-282.3 288-312v-480q0-29.7 21.15-50.85Q330.3-864 360-864h384q29.7 0 50.85 21.15Q816-821.7 816-792v480q0 29.7-21.15 50.85Q773.7-240 744-240H360Zm0-72h384v-480H360v480ZM216-96q-29.7 0-50.85-21.15Q144-138.3 144-168v-552h72v552h456v72H216Zm144-216v-480 480Z" />
		</svg>
	);
}

/** One small icon button of a message's action bar. */
function BarButton(props: {
	readonly hint: string;
	readonly icon: ReactNode;
	readonly label: string;
	readonly mark: string;
	readonly onPress: () => void;
}) {
	return (
		<Tooltip.Root>
			<Tooltip.Trigger
				render={
					<IconButton
						aria-label={props.label}
						data-edit-message={props.mark}
						density="compact"
						hierarchy="tertiary"
						onClick={props.onPress}
					/>
				}
			>
				{props.icon}
			</Tooltip.Trigger>
			<Tooltip.Portal>
				<Tooltip.Positioner side="top">
					<Tooltip.Popup>{props.hint}</Tooltip.Popup>
				</Tooltip.Positioner>
			</Tooltip.Portal>
		</Tooltip.Root>
	);
}

/** The session frame element for `session`. */
function frameOf(session: SessionId): HTMLElement | null {
	return document.querySelector<HTMLElement>(`[data-coding-session="${CSS.escape(session)}"]`);
}

/** The transcript section inside `session`'s frame. */
function transcriptSection(session: SessionId): HTMLElement | null {
	return frameOf(session)?.querySelector<HTMLElement>("section[data-transcript]") ?? null;
}

const EASE = "opacity 180ms cubic-bezier(0.2, 0, 0, 1), transform 180ms cubic-bezier(0.2, 0, 0, 1)";

function reducedMotion(): boolean {
	return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Eases the current transcript out while the edit runs. */
function fadeOut(session: SessionId): void {
	if (reducedMotion()) return;
	const section = transcriptSection(session);
	if (section === null) return;
	section.style.transition = EASE;
	section.style.opacity = "0.25";
	section.style.transform = "translateY(6px)";
}

/** Eases the transcript back in after the new main conversation painted. */
function fadeIn(session: SessionId): void {
	if (reducedMotion()) return;
	const section = transcriptSection(session);
	if (section === null) return;
	section.style.transition = "none";
	section.style.opacity = "0.25";
	section.style.transform = "translateY(6px)";
	void section.offsetWidth;
	requestAnimationFrame(() => {
		section.style.transition = EASE;
		section.style.opacity = "";
		section.style.transform = "";
		window.setTimeout(() => {
			section.style.transition = "";
		}, 220);
	});
}

/** The timestamp shown in `block`'s time element, in milliseconds. */
function timeOf(block: HTMLElement): number | undefined {
	const time = block.querySelector("time[datetime]");
	const value = time?.getAttribute("datetime");
	if (value === null || value === undefined) return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : undefined;
}

/** "Wednesday 15:22": the local weekday and the message's own clock time. */
function stampOf(block: HTMLElement, ms: number): string {
	const clock = block.querySelector("time[datetime]")?.textContent?.trim() ?? "";
	const weekday = WEEKDAY.format(new Date(ms));
	return clock === "" ? weekday : `${weekday} ${clock}`;
}

/** The bubble element of a user message block. */
function bubbleOf(block: HTMLElement): HTMLElement | undefined {
	const time = block.querySelector("time[datetime]");
	const bubble = time?.parentElement?.parentElement;
	return bubble instanceof HTMLElement ? bubble : undefined;
}

/** Shows a message's bubble again after editing was cancelled. */
function restoreBubble(editing: Editing): void {
	if (editing.bubble !== undefined) editing.bubble.style.display = "";
}

/** The words of a user message block, for its copy button and editor. */
function copyTextOf(block: HTMLElement): string {
	const bubble = bubbleOf(block) ?? block;
	const root = bubble.firstElementChild;
	if (!(root instanceof HTMLElement)) return "";
	return (root.innerText || root.textContent || "").trim();
}

/** Places a user message's action row as the block's own footer row below the bubble. The built-in info row
 * (status + time) is hidden so the footer can show the day and time. Returns the hidden info element, if any. */
function place(block: HTMLElement, container: HTMLElement): HTMLElement | undefined {
	const time = block.querySelector("time[datetime]");
	const info = time?.parentElement;
	if (info instanceof HTMLElement) info.style.display = "none";
	block.append(container);
	return info instanceof HTMLElement ? info : undefined;
}

/** Whether two target lists draw the same rows. */
function sameTargets(a: readonly Target[], b: readonly Target[]): boolean {
	return a.length === b.length && a.every((x, i) => x.key === b[i]!.key && x.container === b[i]!.container);
}
