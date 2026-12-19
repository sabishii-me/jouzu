import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { buildSessionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	createLegacySessionMessagesExtension,
	normalizeLegacyAssistant,
	normalizeLegacySessionEntries,
} from "../dist/legacy-session-messages.js";

/** A version 1 session file as an earlier version saved it: string content and no usage. */
function writeLegacySession(directory) {
	const file = join(directory, "legacy.jsonl");
	const at = "2026-01-01T00:00:00.000Z";
	writeFileSync(
		file,
		`${[
			{ type: "session", version: 1, id: "legacy", timestamp: at, cwd: directory },
			{ type: "message", timestamp: at, message: { role: "user", content: "A question from before" } },
			{ type: "message", timestamp: at, message: { role: "assistant", content: "An answer from before." } },
		]
			.map((entry) => JSON.stringify(entry))
			.join("\n")}\n`,
	);
	return file;
}

/** The extension's session_start handler, run against a real session as Pi runs it. */
function start(manager) {
	const handlers = new Map();
	createLegacySessionMessagesExtension().factory({ on: (name, handler) => handlers.set(name, handler) });
	handlers.get("session_start")({ type: "session_start", reason: "resume" }, { sessionManager: manager });
}

test("a session saved by an earlier version can be sized for its next request", (t) => {
	const directory = mkdtempSync(join(tmpdir(), "jouzu-legacy-session-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const manager = SessionManager.open(writeLegacySession(directory), directory, directory);
	// The defect: the runtime reads an answer's content as blocks, so this threw before any request.
	assert.throws(() => estimateContextTokens(buildSessionContext(manager.getEntries()).messages), TypeError);

	start(manager);

	const messages = buildSessionContext(manager.getEntries()).messages;
	const answer = messages.find((message) => message.role === "assistant");
	assert.deepEqual(answer.content, [{ type: "text", text: "An answer from before." }]);
	assert.equal(answer.usage.input, 0);
	assert.equal(answer.usage.cost.total, 0);
	assert.ok(estimateContextTokens(messages).tokens > 0);
});

test("answers in today's shape are left exactly as they are", () => {
	const usage = { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: 1 } };
	const content = [{ type: "text", text: "kept" }];
	const current = { role: "assistant", content, usage };
	assert.equal(normalizeLegacyAssistant(current), false);
	assert.equal(current.content, content);
	assert.equal(current.usage, usage);
});

test("only saved answers are normalized, and each counts once", () => {
	const entries = [
		{ type: "session", version: 1 },
		{ type: "message", message: { role: "user", content: "a plain question stays plain" } },
		{ type: "message", message: { role: "assistant", content: "one" } },
		{ type: "message", message: { role: "assistant" } },
		{ type: "message", message: { role: "assistant", content: "" } },
		{ type: "custom", data: { content: "not a message" } },
	];
	assert.equal(normalizeLegacySessionEntries(entries), 3);
	assert.equal(entries[1].message.content, "a plain question stays plain");
	assert.deepEqual(entries[2].message.content, [{ type: "text", text: "one" }]);
	assert.deepEqual(entries[3].message.content, []);
	assert.deepEqual(entries[4].message.content, []);
	assert.equal(normalizeLegacySessionEntries(entries), 0);
});
