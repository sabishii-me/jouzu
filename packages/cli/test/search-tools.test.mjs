import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ensureSearchTool, ensureSearchTools, searchToolRelease } from "../dist/search-tools.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const unix = process.platform !== "win32";

function fixture(t, content = "#!/bin/sh\necho pinned\n") {
	const root = mkdtempSync(join(tmpdir(), "search tools "));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const name = "ripgrep-16.0.0-x86_64-unknown-linux-musl";
	mkdirSync(join(root, "src", name), { recursive: true });
	writeFileSync(join(root, "src", name, "rg"), content);
	const archive = join(root, `${name}.tar.gz`);
	execFileSync("tar", ["-czf", archive, "-C", join(root, "src"), name]);
	const bytes = readFileSync(archive);
	const release = {
		tool: "rg",
		version: "16.0.0",
		archive: `${name}.tar.gz`,
		url: "https://example.invalid/rg.tar.gz",
		size: bytes.length,
		sha256: digest(bytes),
	};
	const calls = [];
	const download = async (url) => {
		calls.push(url);
		return new Response(bytes);
	};
	const binDir = join(root, "agent", "bin");
	return {
		root,
		binDir,
		calls,
		options: { binDir, platform: "linux", env: { PATH: "" }, download, release: () => release },
		release,
	};
}

test("every supported target pins a GitHub release asset with a SHA-256 digest", () => {
	for (const platform of ["darwin", "linux", "win32"]) {
		for (const arch of ["x64", "arm64"]) {
			for (const tool of ["rg", "fd"]) {
				const release = searchToolRelease(tool, platform, arch);
				assert.ok(release, `${tool} ${platform} ${arch}`);
				assert.match(release.sha256, /^[0-9a-f]{64}$/);
				assert.ok(release.size > 100000);
				assert.ok(release.url.endsWith(`/${release.archive}`));
				const repo = tool === "rg" ? "BurntSushi/ripgrep" : "sharkdp/fd";
				assert.ok(release.url.startsWith(`https://github.com/${repo}/releases/download/`));
				assert.ok(release.archive.endsWith(platform === "win32" ? ".zip" : ".tar.gz"));
			}
		}
	}
	assert.equal(searchToolRelease("rg", "linux", "ia32"), undefined);
	assert.equal(searchToolRelease("fd", "freebsd", "x64"), undefined);
	assert.equal(searchToolRelease("rg", "linux", "x64").version, "16.0.0");
	assert.equal(searchToolRelease("fd", "linux", "x64").version, "10.5.2");
	assert.equal(searchToolRelease("fd", "darwin", "x64").version, "10.3.0");
});

test("a missing tool is installed from the pinned archive with a receipt", { skip: !unix }, async (t) => {
	const { binDir, calls, options } = fixture(t);
	assert.equal(await ensureSearchTool("rg", options), "installed");
	assert.equal(readFileSync(join(binDir, "rg"), "utf8"), "#!/bin/sh\necho pinned\n");
	assert.equal(JSON.parse(readFileSync(join(binDir, ".rg.jouzu.json"), "utf8")).version, "16.0.0");
	assert.equal(calls.length, 1);
	assert.equal(await ensureSearchTool("rg", options), "current");
	assert.equal(calls.length, 1, "a verified copy is not downloaded again");
});

test("a copy Jouzu did not install is replaced by the pinned build", { skip: !unix }, async (t) => {
	const { binDir, options } = fixture(t);
	mkdirSync(binDir, { recursive: true });
	writeFileSync(join(binDir, "rg"), "unverified latest");
	assert.equal(await ensureSearchTool("rg", options), "installed");
	assert.equal(readFileSync(join(binDir, "rg"), "utf8"), "#!/bin/sh\necho pinned\n");
});

test("a digest mismatch installs nothing", async (t) => {
	const { binDir, options, release } = fixture(t);
	const tampered = { ...options, release: () => ({ ...release, sha256: "0".repeat(64) }) };
	assert.equal(await ensureSearchTool("rg", tampered), "failed");
	assert.equal(existsSync(join(binDir, "rg")), false);
	assert.equal(existsSync(join(binDir, ".rg.jouzu.json")), false);
});

test("an oversized download installs nothing", async (t) => {
	const { binDir, options, release } = fixture(t);
	const small = { ...options, release: () => ({ ...release, size: 10 }) };
	assert.equal(await ensureSearchTool("rg", small), "failed");
	assert.equal(existsSync(join(binDir, "rg")), false);
});

test("a failed HTTP response installs nothing", async (t) => {
	const { binDir, options } = fixture(t);
	const failing = { ...options, download: async () => new Response("no", { status: 404 }) };
	assert.equal(await ensureSearchTool("rg", failing), "failed");
	assert.equal(existsSync(join(binDir, "rg")), false);
});

test("a copy on PATH is left for Pi to use", async (t) => {
	const { root, calls, options } = fixture(t);
	const system = join(root, "system");
	mkdirSync(system);
	writeFileSync(join(system, "fdfind"), "");
	const outcome = await ensureSearchTools({ ...options, env: { PATH: system } });
	assert.equal(outcome.fd, "system");
	assert.equal(calls.filter((url) => url.includes("fd")).length, 0);
});

test("offline mode never downloads", async (t) => {
	const { binDir, calls, options } = fixture(t);
	assert.equal(await ensureSearchTool("rg", { ...options, offline: true }), "skipped");
	assert.equal(calls.length, 0);
	assert.equal(existsSync(binDir), false);
});

test("unsupported platforms are left to Pi", async (t) => {
	const { calls, binDir } = fixture(t);
	assert.equal(
		await ensureSearchTool("rg", { binDir, platform: "freebsd", arch: "x64", env: { PATH: "" } }),
		"skipped",
	);
	assert.equal(calls.length, 0);
});

test("startup installs the pinned tools before Pi runs", () => {
	const source = readFileSync(new URL("../src/main-cli.ts", import.meta.url), "utf8");
	const ensure = source.indexOf("await ensureSearchTools(");
	assert.ok(ensure > 0);
	assert.ok(ensure < source.indexOf("await withJouzuOutput(runPi"));
	assert.match(source, /binDir: join\(paths\.agentDir, "bin"\)/);
});
