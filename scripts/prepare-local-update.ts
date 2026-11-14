#!/usr/bin/env bun

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { filterProcessEnv, stripGitRepoLocationEnv } from "@oh-my-pi/pi-utils/env";
import { isEnoent, isFsError } from "@oh-my-pi/pi-utils/fs-error";

type Patch = { file: string; sha256: string; bytes: ArrayBuffer };
const repoRoot = path.resolve(import.meta.dir, "..");
const marker = path.join(repoRoot, "packages/coding-agent/test/cli-restricted-startup.test.ts");
const buildCommands = [
	["bun", "install", "--frozen-lockfile", "--ignore-scripts"],
	["bun", "run", "build:native"],
	["bun", "--cwd=packages/coding-agent", "run", "build"],
];
const childEnv = filterProcessEnv(process.env);
stripGitRepoLocationEnv(childEnv);
// The fixed host build must produce dist/omp, never a cross-target or alternate runtime.
delete childEnv.CROSS_TARGET;
delete childEnv.BUN_COMPILE_EXECUTABLE_PATH;
const cancellation = new AbortController();

function parseArgs(argv: string[]) {
	let upstream: string | undefined;
	let destination: string | undefined;
	let dryRun = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dry-run" && !dryRun) dryRun = true;
		else if (arg === "--upstream" && upstream === undefined) upstream = argv[++i];
		else if (arg === "--destination" && destination === undefined) destination = argv[++i];
		else throw new Error(`Unknown or repeated argument: ${arg}`);
	}
	if (!upstream || !/^[a-f0-9]{40}$/.test(upstream) || !destination || destination.startsWith("--")) {
		throw new Error(
			"Usage: prepare-local-update.ts --upstream <full commit SHA> --destination <new linked worktree> [--dry-run]",
		);
	}
	return { upstream, destination: path.resolve(destination), dryRun };
}

async function requireAbsent(file: string): Promise<void> {
	try {
		await fs.lstat(file);
	} catch (error) {
		if (isEnoent(error)) return;
		throw error;
	}
	throw new Error(`Path must not exist: ${file}`);
}

async function sha256(file: string): Promise<string> {
	return Bun.CryptoHasher.hash("sha256", await Bun.file(file).arrayBuffer(), "hex");
}

async function run(
	cwd: string,
	command: string[],
	options: { input?: ArrayBuffer; env?: Record<string, string>; signal?: AbortSignal | null } = {},
): Promise<string> {
	const signal = options.signal === undefined ? cancellation.signal : options.signal;
	signal?.throwIfAborted();
	const child = Bun.spawn(command, {
		cwd,
		env: options.env ?? childEnv,
		detached: process.platform !== "win32",
		stdin: options.input ? new Uint8Array(options.input) : "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	let escalation: NodeJS.Timeout | undefined;
	const terminationErrors: unknown[] = [];
	const send = (name: NodeJS.Signals) => {
		try {
			if (process.platform === "win32") child.kill(name);
			else process.kill(-child.pid, name);
		} catch (error) {
			if (!isFsError(error) || error.code !== "ESRCH") terminationErrors.push(error);
		}
	};
	const abort = () => {
		send("SIGTERM");
		escalation = setTimeout(() => send("SIGKILL"), 1_000);
	};
	signal?.addEventListener("abort", abort, { once: true });
	try {
		// Drain both pipes and await the owned child before callers can tear down its worktree.
		const [exit, stdout, stderr] = await Promise.allSettled([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		if (exit.status === "rejected" || stdout.status === "rejected" || stderr.status === "rejected") {
			const errors = [exit, stdout, stderr].flatMap(result => (result.status === "rejected" ? [result.reason] : []));
			throw new AggregateError([...errors, ...terminationErrors], "Child exit or output collection failed");
		}
		if (terminationErrors.length) {
			throw new AggregateError([signal?.reason, ...terminationErrors], "Child termination failed");
		}
		signal?.throwIfAborted();
		if (exit.value !== 0)
			throw new Error(`Command failed (${exit.value}): ${command.join(" ")}\n${stdout.value}${stderr.value}`);
		return stdout.value;
	} finally {
		signal?.removeEventListener("abort", abort);
		clearTimeout(escalation);
	}
}

function git(cwd: string, args: string[], options?: { input?: ArrayBuffer; signal?: AbortSignal | null }) {
	// Maintenance plumbing needs no native addon and must not run checkout hooks.
	return run(cwd, ["git", "-c", `core.hooksPath=${os.devNull}`, ...args], options);
}

async function loadSeries(): Promise<{ manifestSha256: string; patches: Patch[] }> {
	const directory = path.join(repoRoot, "scripts/local-patches");
	const bytes = await Bun.file(path.join(directory, "series.json")).arrayBuffer();
	const manifest: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	if (
		!manifest ||
		typeof manifest !== "object" ||
		!("patches" in manifest) ||
		!Array.isArray(manifest.patches) ||
		manifest.patches.length === 0
	) {
		throw new Error("Patch manifest requires a nonempty patches array");
	}
	const seen = new Set<string>();
	const patches: Patch[] = [];
	for (const entry of manifest.patches) {
		if (
			!entry ||
			typeof entry !== "object" ||
			!("file" in entry) ||
			!("sha256" in entry) ||
			typeof entry.file !== "string" ||
			!/^[A-Za-z0-9][A-Za-z0-9._-]*\.patch$/.test(entry.file) ||
			typeof entry.sha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(entry.sha256) ||
			seen.has(entry.file)
		) {
			throw new Error("Invalid patch filename, SHA256, or duplicate manifest entry");
		}
		seen.add(entry.file);
		const file = path.join(directory, entry.file);
		if (!(await fs.lstat(file)).isFile()) throw new Error(`Patch must be a regular file: ${entry.file}`);
		const patchBytes = await Bun.file(file).arrayBuffer();
		if (Bun.CryptoHasher.hash("sha256", patchBytes, "hex") !== entry.sha256) {
			throw new Error(`Patch SHA256 mismatch: ${entry.file}`);
		}
		const text = new TextDecoder("utf-8", { fatal: true }).decode(patchBytes);
		if (!/^diff --git /m.test(text)) throw new Error(`Missing Git patch content: ${entry.file}`);
		patches.push({ file: entry.file, sha256: entry.sha256, bytes: patchBytes });
	}
	return { manifestSha256: Bun.CryptoHasher.hash("sha256", bytes, "hex"), patches };
}

async function main(): Promise<void> {
	const options = parseArgs(process.argv.slice(2));
	// Admit every patch before creating a worktree or running any build command.
	const series = await loadSeries();
	await requireAbsent(options.destination);
	const parent = await fs.realpath(path.dirname(options.destination));
	const destination = path.join(parent, path.basename(options.destination));
	const resolved = (await git(repoRoot, ["rev-parse", "--verify", `${options.upstream}^{commit}`])).trim();
	if (resolved !== options.upstream) throw new Error("Approved upstream commit is not available locally");
	const temporary = options.dryRun ? await fs.mkdtemp(path.join(parent, ".omp-update-check-")) : undefined;
	const candidate = temporary ? path.join(temporary, "worktree") : destination;
	let created = false;
	const operationErrors: unknown[] = [];
	try {
		// An interrupted add may already have registered the worktree before its child exits.
		created = true;
		await git(repoRoot, ["worktree", "add", "--detach", candidate, options.upstream]);
		for (const patch of series.patches) {
			// Feed the admitted bytes, not mutable patch paths. No retries, merge, or rejects.
			await git(candidate, ["-c", "apply.ignoreWhitespace=false", "apply", "--whitespace=nowarn", "--check", "-"], {
				input: patch.bytes,
			});
			await git(candidate, ["-c", "apply.ignoreWhitespace=false", "apply", "--whitespace=nowarn", "-"], {
				input: patch.bytes,
			});
			console.log(`Checked and applied ${patch.file}`);
		}
		const binary = path.join(candidate, "packages/coding-agent/dist/omp");
		if (options.dryRun) {
			console.log(`Dry run: full patch series applies to ${options.upstream}. No binary built or verified.`);
			console.log(`Future candidate: ${destination}`);
			for (const command of buildCommands) console.log(`Future build command: ${command.join(" ")}`);
			console.log(
				`Future verification: OMP_TEST_BINARY=<candidate>/packages/coding-agent/dist/omp OMP_TEST_BINARY_SHA256=<computed SHA256> bun test ${marker}`,
			);
			return;
		}
		const receipt = path.join(candidate, ".agent/local-update-receipt.json");
		await requireAbsent(receipt);
		await requireAbsent(binary);
		const markerSha256 = await sha256(marker);
		for (const command of buildCommands) process.stdout.write(await run(candidate, command));
		if (!(await fs.lstat(binary)).isFile() || (await fs.realpath(binary)) !== binary) {
			throw new Error("Staged binary must be a regular file inside the candidate worktree");
		}
		const binarySha256 = await sha256(binary);
		process.stdout.write(
			await run(repoRoot, ["bun", "test", marker], {
				env: { ...childEnv, OMP_TEST_BINARY: binary, OMP_TEST_BINARY_SHA256: binarySha256 },
			}),
		);
		if ((await sha256(binary)) !== binarySha256 || (await sha256(marker)) !== markerSha256) {
			throw new Error("Binary or marker suite changed during verification; no receipt issued");
		}
		const identity = {
			upstream: options.upstream,
			manifestSha256: series.manifestSha256,
			patches: series.patches.map(({ file, sha256: digest }) => ({ file, sha256: digest })),
			binary: { path: binary, sha256: binarySha256 },
			verification: { path: marker, sha256: markerSha256, passed: true },
		};
		await fs.mkdir(path.dirname(receipt), { recursive: true });
		if ((await fs.realpath(path.dirname(receipt))) !== path.dirname(receipt)) {
			throw new Error("Receipt directory must be inside the candidate worktree");
		}
		cancellation.signal.throwIfAborted();
		await fs.writeFile(receipt, `${JSON.stringify(identity, null, 2)}\n`, { flag: "wx" });
		console.log(`Verified staged candidate; identity receipt: ${receipt}. Activation is separate.`);
	} catch (error) {
		operationErrors.push(error);
		throw error;
	} finally {
		const cleanupErrors: unknown[] = [];
		if (temporary) {
			try {
				if (created) await git(repoRoot, ["worktree", "remove", "--force", candidate], { signal: null });
			} catch (error) {
				cleanupErrors.push(error);
			}
			try {
				await fs.rm(temporary, { recursive: true, force: true });
			} catch (error) {
				cleanupErrors.push(error);
			}
		}
		if (cleanupErrors.length) {
			const errors = [...operationErrors, ...cleanupErrors];
			throw new AggregateError(errors, `Preparation or cleanup failed:\n${errors.map(String).join("\n")}`);
		}
		if (operationErrors.length === 0) cancellation.signal.throwIfAborted();
	}
}

if (import.meta.main) {
	const interrupt = () => cancellation.abort(new Error("Local update preparation interrupted by SIGINT"));
	const terminate = () => cancellation.abort(new Error("Local update preparation interrupted by SIGTERM"));
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		await main();
	} catch (error) {
		console.error(error);
		process.exitCode = 1;
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}
