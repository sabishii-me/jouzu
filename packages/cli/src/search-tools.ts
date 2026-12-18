import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

/**
 * Pi downloads the latest fd and ripgrep release into its agent `bin` directory
 * when neither its directory nor PATH has them, without a version pin or a
 * digest check. Jouzu installs reviewed releases there first, so Pi finds them
 * and never fetches an unreviewed build.
 *
 * Update a pin only together with every digest: ripgrep publishes a `.sha256`
 * file per asset; fd digests are computed from the release assets.
 */
export const RIPGREP_VERSION = "16.0.0";
export const FD_VERSION = "10.5.2";
// Pi keeps fd 10.3.0 on Intel macOS; later fd builds there need a newer macOS.
export const FD_DARWIN_X64_VERSION = "10.3.0";

export type SearchTool = "rg" | "fd";
export interface SearchToolRelease {
	tool: SearchTool;
	version: string;
	/** Archive name; the binary sits in a top-level directory named like the archive without its extension. */
	archive: string;
	url: string;
	size: number;
	sha256: string;
}

type Target =
	| "x86_64-apple-darwin"
	| "aarch64-apple-darwin"
	| "x86_64-unknown-linux-musl"
	| "aarch64-unknown-linux-musl"
	| "x86_64-pc-windows-msvc"
	| "aarch64-pc-windows-msvc";

const RIPGREP: Record<Target, [number, string]> = {
	"x86_64-apple-darwin": [1855282, "aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa"],
	"aarch64-apple-darwin": [1750703, "5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1"],
	"x86_64-unknown-linux-musl": [2230229, "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0"],
	"aarch64-unknown-linux-musl": [1988157, "374f1886be881e8e8683d7107278f7af1b6017fda75eb97de71f5783f42b0110"],
	"x86_64-pc-windows-msvc": [1782487, "f418ae83e63046a94a7b5f3a44bf3a169f66e689164856ecee02547131c73931"],
	"aarch64-pc-windows-msvc": [1672586, "3302ede09745d33ca2b287bf3c6434c54cb35c3b408a7d3a265939961add5a1a"],
};
const FD: Record<Target, [number, string]> = {
	"x86_64-apple-darwin": [1430203, "50d30f13fe3d5914b14c4fff5abcbd4d0cdab4b855970a6956f4f006c17117a3"],
	"aarch64-apple-darwin": [1349389, "81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162"],
	"x86_64-unknown-linux-musl": [1798931, "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694"],
	"aarch64-unknown-linux-musl": [1643779, "63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a"],
	"x86_64-pc-windows-msvc": [1564536, "7edac75ef96b7e9a01ebb251a21ee86ea365a09adcfb865f1ec3346a906153b6"],
	"aarch64-pc-windows-msvc": [1388549, "0ee570ad513e6e1909642dbd79bf7177cf3457652e912c27726582c0f49df86e"],
};

/** Mirrors Pi's mapping: only x64 and arm64 on macOS, Linux and Windows have prebuilt downloads. */
function releaseTarget(platform: string, arch: string): Target | undefined {
	const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : undefined;
	if (!cpu) return undefined;
	if (platform === "darwin") return `${cpu}-apple-darwin`;
	if (platform === "linux") return `${cpu}-unknown-linux-musl`;
	if (platform === "win32") return `${cpu}-pc-windows-msvc`;
	return undefined;
}

export function searchToolRelease(
	tool: SearchTool,
	platform: string = process.platform,
	arch: string = process.arch,
): SearchToolRelease | undefined {
	const target = releaseTarget(platform, arch);
	if (!target) return undefined;
	const extension = platform === "win32" ? "zip" : "tar.gz";
	if (tool === "rg") {
		const [size, sha256] = RIPGREP[target];
		const archive = `ripgrep-${RIPGREP_VERSION}-${target}.${extension}`;
		return {
			tool,
			version: RIPGREP_VERSION,
			archive,
			url: `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/${archive}`,
			size,
			sha256,
		};
	}
	const version = target === "x86_64-apple-darwin" ? FD_DARWIN_X64_VERSION : FD_VERSION;
	const [size, sha256] = FD[target];
	const archive = `fd-v${version}-${target}.${extension}`;
	return {
		tool,
		version,
		archive,
		url: `https://github.com/sharkdp/fd/releases/download/v${version}/${archive}`,
		size,
		sha256,
	};
}

/** The names Pi accepts on PATH before it downloads a copy. */
const SYSTEM_NAMES: Record<SearchTool, string[]> = { rg: ["rg"], fd: ["fd", "fdfind"] };

function onPath(names: string[], platform: string, env: NodeJS.ProcessEnv): boolean {
	const extensions = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""];
	for (const directory of (env.PATH ?? env.Path ?? "").split(delimiter)) {
		if (!directory) continue;
		for (const name of names) {
			for (const extension of extensions) {
				try {
					if (statSync(join(directory, name + extension.toLowerCase())).isFile()) return true;
					if (extension && statSync(join(directory, name + extension)).isFile()) return true;
				} catch {
					// Not in this directory.
				}
			}
		}
	}
	return false;
}

function extractBinary(archive: string, directory: string, release: SearchToolRelease, binary: string) {
	// Only run the system extractor after the complete archive matches its pinned digest.
	// Windows ships bsdtar, which detects the zip format from the file contents.
	const windows = process.platform === "win32";
	const tar = windows
		? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
		: existsSync("/usr/bin/tar")
			? "/usr/bin/tar"
			: "/bin/tar";
	const root = release.archive.replace(/\.(?:tar\.gz|zip)$/u, "");
	execFileSync(
		tar,
		[windows ? "-xf" : "-xzf", archive, "-C", directory, "--strip-components", "1", `${root}/${binary}`],
		{ stdio: "ignore", timeout: 60000, windowsHide: true },
	);
}

async function downloadArchive(response: Response, path: string, release: SearchToolRelease, signal: AbortSignal) {
	if (!response.ok || !response.body) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`${release.tool} download failed: HTTP ${response.status}`);
	}
	const hash = createHash("sha256");
	let size = 0;
	const body = response.body;
	async function* chunks() {
		for await (const chunk of body) {
			size += chunk.byteLength;
			if (size > release.size) throw new Error(`Oversized ${release.tool} archive`);
			hash.update(chunk);
			yield chunk;
		}
	}
	await writeFile(path, chunks(), { flag: "wx", mode: 0o600, signal });
	if (size !== release.size || hash.digest("hex") !== release.sha256)
		throw new Error(`Invalid ${release.tool} archive digest`);
}

interface Receipt {
	version: string;
	sha256: string;
	size: number;
}
const receiptName = (tool: SearchTool) => `.${tool}.jouzu.json`;

function installedReceipt(binDir: string, binary: string, tool: SearchTool): Receipt | undefined {
	try {
		const receipt = JSON.parse(readFileSync(join(binDir, receiptName(tool)), "utf8")) as Receipt;
		const bytes = readFileSync(join(binDir, binary));
		if (bytes.length !== receipt.size) return undefined;
		if (createHash("sha256").update(bytes).digest("hex") !== receipt.sha256) return undefined;
		return receipt;
	} catch {
		return undefined;
	}
}

export interface SearchToolOptions {
	/** Pi's agent `bin` directory. */
	binDir: string;
	offline?: boolean;
	platform?: string;
	arch?: string;
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	download?: (url: string, signal: AbortSignal) => Promise<Response>;
	/** Test seam for the release pin. */
	release?: (tool: SearchTool) => SearchToolRelease | undefined;
	extract?: (archive: string, directory: string, release: SearchToolRelease, binary: string) => void;
}

export type SearchToolOutcome = "installed" | "current" | "system" | "skipped" | "failed";

/**
 * Ensure Pi's `bin` directory holds the pinned build of `tool`, unless Pi would
 * use a copy on PATH. A copy in `bin` that Jouzu did not install is replaced,
 * because it came from an unpinned, unverified download.
 */
export async function ensureSearchTool(tool: SearchTool, options: SearchToolOptions): Promise<SearchToolOutcome> {
	const platform = options.platform ?? process.platform;
	const release = options.release
		? options.release(tool)
		: searchToolRelease(tool, platform, options.arch ?? process.arch);
	if (!release) return "skipped";
	const binary = tool + (platform === "win32" ? ".exe" : "");
	const destination = join(options.binDir, binary);
	const present = existsSync(destination);
	const receipt = present ? installedReceipt(options.binDir, binary, tool) : undefined;
	if (receipt?.version === release.version) return "current";
	if (!present && onPath(SYSTEM_NAMES[tool], platform, options.env ?? process.env)) return "system";
	if (options.offline) return "skipped";
	const signal = AbortSignal.timeout(options.timeoutMs ?? 60000);
	const download = options.download ?? ((url: string, abort: AbortSignal) => fetch(url, { signal: abort }));
	const extract = options.extract ?? extractBinary;
	mkdirSync(options.binDir, { recursive: true, mode: 0o700 });
	const staging = mkdtempSync(join(options.binDir, `.jouzu-${tool}-`));
	try {
		const archive = join(staging, "archive");
		await downloadArchive(await download(release.url, signal), archive, release, signal);
		signal.throwIfAborted();
		const unpacked = join(staging, "out");
		mkdirSync(unpacked, { mode: 0o700 });
		extract(archive, unpacked, release, binary);
		const extracted = join(unpacked, binary);
		const bytes = readFileSync(extracted);
		const entry: Receipt = {
			version: release.version,
			sha256: createHash("sha256").update(bytes).digest("hex"),
			size: bytes.length,
		};
		if (platform !== "win32") chmodSync(extracted, 0o755);
		const pendingReceipt = join(staging, "receipt.json");
		await writeFile(pendingReceipt, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		// Write the binary last so a concurrent start never sees a receipt for a different file.
		renameSync(pendingReceipt, join(options.binDir, receiptName(tool)));
		renameSync(extracted, destination);
		return "installed";
	} catch {
		return "failed";
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** Install both pinned search tools; failures leave Pi's own behavior in place. */
export async function ensureSearchTools(options: SearchToolOptions): Promise<Record<SearchTool, SearchToolOutcome>> {
	const [rg, fd] = await Promise.all([ensureSearchTool("rg", options), ensureSearchTool("fd", options)]);
	return { rg, fd };
}
