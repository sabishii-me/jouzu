import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/** The usage of an answer whose session file recorded none. */
function emptyUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

type LegacyAssistant = { role: "assistant"; content?: unknown; usage?: unknown };

/**
 * Brings one saved answer to the shape the current runtime reads, in place. Returns whether it
 * changed. Only fields the file lacks are added; text that is present is never altered.
 */
export function normalizeLegacyAssistant(message: LegacyAssistant): boolean {
	let changed = false;
	if (typeof message.content === "string") {
		message.content = message.content ? [{ type: "text", text: message.content }] : [];
		changed = true;
	} else if (message.content === undefined || message.content === null) {
		message.content = [];
		changed = true;
	}
	if (message.usage === undefined || message.usage === null) {
		message.usage = emptyUsage();
		changed = true;
	}
	return changed;
}

/** Normalizes every saved answer of the given session entries; returns how many changed. */
export function normalizeLegacySessionEntries(entries: readonly unknown[]): number {
	let count = 0;
	for (const entry of entries) {
		const { type, message } = (entry ?? {}) as { type?: unknown; message?: unknown };
		if (type !== "message" || !message || typeof message !== "object") continue;
		if ((message as { role?: unknown }).role !== "assistant") continue;
		if (normalizeLegacyAssistant(message as LegacyAssistant)) count++;
	}
	return count;
}

/**
 * Sessions saved by earlier versions can hold answers whose content is a plain string and which
 * carry no usage. The current runtime reads an answer's content as a list of blocks and adds up
 * its usage, so every request in such a session failed before it was sent, and its statistics
 * could not be read. The loaded entries are normalized in memory as soon as a session starts or
 * is switched to, before any request is built from them; the file itself is not rewritten.
 */
export function createLegacySessionMessagesExtension(): InlineExtension {
	return {
		name: "jouzu-legacy-session-messages",
		factory(pi) {
			pi.on("session_start", (_event, ctx) => {
				normalizeLegacySessionEntries(ctx.sessionManager.getEntries());
			});
		},
	};
}
