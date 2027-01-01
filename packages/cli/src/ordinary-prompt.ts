import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type Dialog = "select" | "input" | "editor" | "confirm";
type UI = ExtensionContext["ui"];

/** Only for answers to the agent, never for permissions or local controls. */
export async function askOrdinary<M extends Dialog>(
	{ ui }: ExtensionContext,
	method: M,
	...args: Parameters<UI[M]>
): Promise<Awaited<ReturnType<UI[M]>>> {
	const key = "shisa.promptSource";
	// RPC binds the status to the next line. Do not yield before calling the dialog.
	const ask = ui[method].bind(ui) as (...args: Parameters<UI[M]>) => ReturnType<UI[M]>;
	ui.setStatus(key, JSON.stringify({ v: 1, kind: "ordinary" }));
	try {
		return await ask(...args);
	} finally {
		ui.setStatus(key, undefined);
	}
}
