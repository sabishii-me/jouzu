import assert from "node:assert/strict";
import { test } from "node:test";
import { askOrdinary } from "../dist/ordinary-prompt.js";

for (const method of ["select", "input", "editor", "confirm"]) {
	test(`ordinary ${method} follows its marker synchronously and clears on settlement`, async () => {
		const calls = [];
		const { promise, resolve, reject } = Promise.withResolvers();
		const ui = {
			setStatus: (...args) => calls.push(args),
			[method]: (...args) => {
				calls.push([method, ...args]);
				return promise;
			},
		};
		const result = askOrdinary({ ui }, method, "Question", "detail");
		assert.deepEqual(calls, [
			["shisa.promptSource", '{"v":1,"kind":"ordinary"}'],
			[method, "Question", "detail"],
		]);
		if (method === "editor") {
			reject(new Error("cancelled"));
			await assert.rejects(result, /cancelled/);
		} else {
			resolve("answer");
			assert.equal(await result, "answer");
		}
		assert.deepEqual(calls.slice(2), [["shisa.promptSource", undefined]]);
	});
}
