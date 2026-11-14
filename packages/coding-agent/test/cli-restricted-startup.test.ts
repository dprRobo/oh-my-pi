import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getAddonFilenames } from "../../natives/native/loader-state";
import { version as nativeVersion } from "../../natives/package.json" with { type: "json" };
import { RpcClient } from "../src/modes/rpc/rpc-client";

const fixtures = path.join(import.meta.dir, "fixtures/restricted-startup");
const sourceCli = path.join(import.meta.dir, "../src/cli.ts");
const sourceConfig = path.join(fixtures, "tsconfig.json");
const binary = Bun.env.OMP_TEST_BINARY;
const baseline = Bun.env.OMP_TEST_PREPATCH_BASELINE === "1";
const launcher = binary ? [binary] : [process.execPath, "--tsconfig-override", sourceConfig, sourceCli];

type Audit = { event: string };
type ChatRequest = { messages: { role: string }[]; tools?: { function: { name: string } }[] };
type Fixture = {
	root: string;
	project: string;
	trusted: string;
	trustedPackage: string;
	requestedTool: string;
	audit: string;
	env: Record<string, string>;
	offered: string[][];
	requests: { method: string; path: string }[];
	server: { stop(closeActiveConnections?: boolean): void };
};

async function admittedLauncher(): Promise<void> {
	if (baseline && binary) throw new Error("Prepatch baseline is source-only, never a binary acceptance gate");
	if (!binary) return;
	if (!path.isAbsolute(binary)) throw new Error("OMP_TEST_BINARY must be absolute");
	const digest = Bun.env.OMP_TEST_BINARY_SHA256;
	if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("OMP_TEST_BINARY_SHA256 is required");
	expect(Bun.CryptoHasher.hash("sha256", await Bun.file(binary).arrayBuffer(), "hex")).toBe(digest);
}

async function seed(
	options: { requestedTool?: "checkpoint" | "rewind"; nativeInstallDir?: string } = {},
): Promise<Fixture> {
	await admittedLauncher();
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-confinement-"));
	const home = path.join(root, "home");
	const agent = path.join(home, ".omp/agent");
	const project = path.join(root, "candidate");
	const trustedPackage = path.join(root, "operator-owned-package");
	const trusted = path.join(trustedPackage, "trusted.mjs");
	const audit = path.join(root, "audit.jsonl");
	const nativeDir = path.join(root, "natives");
	const requestedTool = options.requestedTool ?? "ui_exec";
	await fs.mkdir(project, { recursive: true });
	await Bun.write(audit, "");
	await Bun.write(
		trusted,
		Bun.file(path.join(fixtures, options.requestedTool ? "checkpoint-extension.mjs" : "trusted-extension.mjs")),
	);
	for (const dir of [agent, path.join(project, ".omp"), trustedPackage]) {
		const scope = dir === agent ? "USER" : dir === trustedPackage ? "sibling" : "project";
		for (const relative of [`extensions/${scope}.js`, `hooks/pre/${scope}.js`, `hooks/post/${scope}.js`]) {
			await Bun.write(path.join(dir, relative), Bun.file(path.join(fixtures, "ambient-extension.mjs")));
		}
		await Bun.write(path.join(dir, `tools/${scope}.js`), Bun.file(path.join(fixtures, "ambient-tool.mjs")));
		await Bun.write(
			path.join(dir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					[scope]: { command: process.execPath, args: [path.join(fixtures, "mcp-peer.ts"), audit, scope] },
				},
			}),
		);
	}
	await Bun.write(
		path.join(trustedPackage, "package.json"),
		JSON.stringify({ name: "operator-fixture", type: "module", main: "trusted.mjs" }),
	);
	await Bun.write(
		path.join(agent, "config.yml"),
		JSON.stringify({
			autoResume: false,
			retry: { enabled: false, modelFallback: false },
			compaction: { enabled: false },
			checkpoint: { enabled: options.requestedTool !== undefined },
			startup: { showSplash: false, setupWizard: false, changelogMode: "hidden", checkUpdate: false },
			marketplace: { autoUpdate: "off" },
			telemetry: { otlpExportEnabled: false },
		}),
	);
	if (!binary) {
		const filenames = getAddonFilenames({
			tag: `${process.platform}-${process.arch}`,
			arch: process.arch,
			variant: "baseline",
		});
		const installDir = options.nativeInstallDir ?? path.resolve(import.meta.dir, "../../natives/native");
		const candidates = options.nativeInstallDir
			? filenames.map(filename => path.join(installDir, filename))
			: Bun.env.OMP_TEST_NATIVE_ADDON
				? [Bun.env.OMP_TEST_NATIVE_ADDON]
				: filenames.flatMap(filename => [
						path.join(installDir, filename),
						...(Bun.env.PI_NATIVES_DIR ? [path.join(Bun.env.PI_NATIVES_DIR, nativeVersion, filename)] : []),
					]);
		let copied = false;
		for (const addon of candidates) {
			if (!(await Bun.file(addon).exists())) continue;
			await Bun.write(path.join(nativeDir, nativeVersion, path.basename(addon)), Bun.file(addon));
			copied = true;
			break;
		}
		if (!copied)
			throw new Error(
				`Source confinement tests need the normal native artifact prerequisite; checked: ${candidates.join(", ")}`,
			);
	}
	const env: Record<string, string> = {
		PATH: `${path.dirname(process.execPath)}${path.delimiter}${Bun.env.PATH ?? ""}`,
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: path.join(home, ".config"),
		XDG_DATA_HOME: path.join(home, ".local/share"),
		XDG_CACHE_HOME: path.join(home, ".cache"),
		PI_CODING_AGENT_DIR: agent,
		PI_CONFIG_DIR: ".omp",
		PI_NO_TITLE: "1",
		PI_NATIVES_DIR: nativeDir,
		PI_NATIVE_VARIANT: "baseline",
		OMP_CONFINEMENT_AUDIT: audit,
		CI: "true",
		NO_COLOR: "1",
		OMP_CONFINEMENT_REQUESTED_TOOL: requestedTool,
	};
	const offered: string[][] = [];
	const requests: { method: string; path: string }[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			requests.push({ method: request.method, path: pathname });
			if (request.method === "GET" && pathname === "/v1/models") {
				return Response.json({ object: "list", data: [{ id: "fixture", object: "model", owned_by: "fixture" }] });
			}
			if (request.method !== "POST" || pathname !== "/v1/chat/completions")
				return new Response("not found", { status: 404 });
			const body = (await request.json()) as ChatRequest;
			offered.push((body.tools ?? []).map(tool => tool.function.name).sort());
			// This probes checkpoint's advertised admission, not its independent
			// name-specific checkpoint/rewind lifecycle and mandatory followup.
			const done = options.requestedTool === "checkpoint" || body.messages.at(-1)?.role === "tool";
			const delta = done
				? { role: "assistant", content: "settled fixture turn" }
				: {
						role: "assistant",
						tool_calls: [
							{
								index: 0,
								id: "fixture-tool",
								type: "function",
								function: { name: requestedTool, arguments: "{}" },
							},
						],
					};
			const base = { id: "fixture", object: "chat.completion.chunk", created: 0, model: "fixture" };
			const chunks = [
				{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
				{ ...base, choices: [{ index: 0, delta: {}, finish_reason: done ? "stop" : "tool_calls" }] },
				{ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
			];
			return new Response(`${chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	await Bun.write(
		path.join(agent, "models.yml"),
		JSON.stringify({
			providers: {
				fixture: {
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					auth: "none",
					api: "openai-completions",
					models: [
						{ id: "fixture", name: "Loopback fixture", reasoning: false, contextWindow: 32768, maxTokens: 1024 },
					],
				},
				"fixture-thinking": {
					baseUrl: `http://127.0.0.1:${server.port}/v1`,
					auth: "none",
					api: "openai-responses",
					models: [
						{
							id: "scratchpad",
							name: "Loopback model-switch fixture",
							reasoning: false,
							contextWindow: 32768,
							maxTokens: 1024,
						},
					],
				},
			},
		}),
	);
	return { root, project, trusted, trustedPackage, requestedTool, audit, env, offered, requests, server };
}

async function entries(fixture: Fixture): Promise<string[]> {
	return (Bun.JSONL.parse(await Bun.file(fixture.audit).text()) as Audit[]).map(entry => entry.event);
}

const common = ["--mode", "rpc", "--model", "fixture/fixture", "--no-skills", "--no-rules", "--no-lsp", "--no-prewalk"];

async function observe(fixture: Fixture, args: string[], resume?: string, exerciseRuntime = false) {
	const child = Bun.spawn([...launcher, ...common, ...args, ...(resume ? ["--resume", resume] : [])], {
		cwd: fixture.project,
		env: fixture.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 30_000,
	});
	let stderr = "";
	const draining = (async () => {
		for await (const bytes of child.stderr) stderr += new TextDecoder().decode(bytes);
	})();
	using client = new RpcClient({
		spawn: () => ({
			stdin: child.stdin,
			stdout: child.stdout,
			exited: child.exited,
			peekStderr: () => stderr,
			kill: () => child.kill(),
		}),
	});
	try {
		await client.start();
		const startup = await client.getState();
		let runtime:
			| { hostAccepted: boolean; hostError?: string; afterHost?: string[]; afterThinking?: string[] }
			| undefined;
		if (exerciseRuntime) {
			runtime = { hostAccepted: false };
			try {
				await client.setCustomTools([
					{
						name: "rpc_host_extra",
						description: "A new host tool outside the module admission.",
						parameters: { type: "object", properties: {} },
						execute: () => "host-only-fixture-effect",
					},
				]);
				runtime.hostAccepted = true;
			} catch (error) {
				runtime.hostError = String(error);
			}
			runtime.afterHost = (await client.getState()).dumpTools?.map(tool => tool.name).sort();
			await client.setModel("fixture-thinking", "scratchpad");
			runtime.afterThinking = (await client.getState()).dumpTools?.map(tool => tool.name).sort();
			await client.setModel("fixture", "fixture");
		}
		const events = await client.promptAndWait("execute fixture effect", undefined, 15_000);
		await client.waitForSettled(15_000);
		const settled = await client.getState();
		expect(events.filter(event => event.type === "tool_execution_end")).toEqual(
			fixture.requestedTool === "checkpoint"
				? []
				: [expect.objectContaining({ toolName: fixture.requestedTool, isError: false })],
		);
		expect(settled.isSettled).toBe(true);
		if (!settled.sessionFile) throw new Error("CLI did not persist the fixture turn");
		return {
			startup: startup.dumpTools?.map(tool => tool.name).sort(),
			settled: settled.dumpTools?.map(tool => tool.name).sort(),
			session: settled.sessionFile,
			runtime,
			requestedDescription: startup.dumpTools?.find(tool => tool.name === fixture.requestedTool)?.description,
		};
	} finally {
		child.stdin.end();
		await child.exited;
		await draining;
	}
}

// Governance CLI-RS-1: the only prepatch difference is omission of the new flag.
// Existing --trusted-extension already suppresses extension discovery, but not
// ambient MCP/custom-tool startup. Unknown-flag rejection is NOT behavioral red.
test("restricted startup confines source CLI startup, settled turns and cold resume; normal USER MCP still starts", async () => {
	const fixture = await seed();
	try {
		await observe(fixture, ["--extension", fixture.trusted, "--tools", "ui_exec"]);
		const normal = await entries(fixture);
		console.log(JSON.stringify({ governance: "CLI-RS-1-normal-control", audit: normal, requests: fixture.requests }));
		expect(normal).toContain("ambient:mcp:USER:spawn");
		expect(normal).toContain("ambient:mcp:project:spawn");
		for (const [root, scope] of [
			["agent", "USER"],
			[".omp", "project"],
		]) {
			expect(normal.some(event => event.includes(`/${root}/extensions/${scope}.js:factory`))).toBe(true);
			expect(normal.some(event => event.includes(`/${root}/hooks/pre/${scope}.js:factory`))).toBe(true);
			expect(normal.some(event => event.includes(`/${root}/hooks/post/${scope}.js:factory`))).toBe(true);
			expect(normal.some(event => event.includes(`/${root}/tools/${scope}.js:factory`))).toBe(true);
		}
		await Bun.write(fixture.audit, "");
		fixture.offered.length = 0;
		const args = [
			...(baseline ? [] : ["--restricted-startup"]),
			"--trusted-extension",
			fixture.trusted,
			"--tools",
			"ui_exec",
		];
		const first = await observe(fixture, args);
		const cold = await observe(fixture, args, first.session);
		expect(cold.session).toBe(first.session);
		const audit = await entries(fixture);
		expect(audit.filter(event => event === "ui_exec:execute")).toHaveLength(2);
		expect(audit.filter(event => event === "trusted:factory")).toHaveLength(2);
		expect(audit.filter(event => event === "trusted:session_start")).toHaveLength(2);
		expect(audit.filter(event => event === "trusted:agent_end")).toHaveLength(2);
		console.log(JSON.stringify({ governance: "CLI-RS-1", baseline, first, cold, audit, offered: fixture.offered }));
		expect(
			audit.filter(event => event.startsWith("ambient:")),
			"ambient import/factory/spawn occurred before or after the first settled turn or cold resume",
		).toEqual([]);
		for (const inventory of [first.startup, first.settled, cold.startup, cold.settled, ...fixture.offered]) {
			expect(inventory).toEqual(["ui_exec"]);
		}
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 120_000);

// CLI-RS-2: invalid startup requests must fail before importing even the trusted
// module or any ambient module/peer, not merely fail eventual tool inventory.
test("restricted startup refuses missing admission and incompatible ambient arguments before effects", async () => {
	const fixture = await seed();
	try {
		const valid = ["--trusted-extension", fixture.trusted, "--tools", "ui_exec"];
		const cases = [
			[],
			["--tools", "ui_exec"],
			["--trusted-extension", fixture.trusted],
			["--trusted-extension", fixture.trusted, "--tools", ""],
			["--trusted-extension", fixture.trusted, "--trusted-extension", fixture.trusted, "--tools", "ui_exec"],
			["--trusted-extension", fixture.trustedPackage, "--tools", "ui_exec"],
			["--trusted-extension", path.join(fixture.root, "missing.mjs"), "--tools", "ui_exec"],
			[...valid, "--plugin-dir", fixture.trustedPackage],
			[...valid, "--extension", fixture.trusted],
			[...valid, "-e", fixture.trusted],
			[...valid, "--hook", fixture.trusted],
			[...valid, "--mode", "acp"],
		];
		for (const args of cases) {
			const child = Bun.spawn([...launcher, ...common, "--restricted-startup", ...args], {
				cwd: fixture.project,
				env: fixture.env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				timeout: 15_000,
			});
			const [exit, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exit, `${JSON.stringify(args)}\n${stdout}\n${stderr}`).not.toBe(0);
			expect(`${stdout}\n${stderr}`).not.toMatch(/unknown (?:option|flag)|unrecognized (?:option|flag)/i);
			expect(await entries(fixture), JSON.stringify(args)).toEqual([]);
		}
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 180_000);

test("RS-03 runtime host registration and model-driven think cannot widen module-only admission; normal mode remains extensible", async () => {
	const fixture = await seed();
	try {
		const admission = ["--trusted-extension", fixture.trusted, "--tools", "ui_exec", "--external-thinking"];
		const normal = await observe(fixture, admission, undefined, true);
		expect(normal.runtime?.hostAccepted).toBe(true);
		expect(normal.runtime?.afterHost).toContain("rpc_host_extra");
		expect(normal.startup).not.toContain("think");
		expect(normal.runtime?.afterThinking).toContain("think");
		fixture.offered.length = 0;
		const restricted = await observe(fixture, ["--restricted-startup", ...admission], undefined, true);
		console.log(JSON.stringify({ governance: "RS-03", normal, restricted, offered: fixture.offered }));
		expect(restricted.runtime?.hostAccepted, "restricted session accepted a new RPC host tool").toBe(false);
		expect(restricted.runtime?.hostError).toBeDefined();
		for (const inventory of [
			restricted.startup,
			restricted.runtime?.afterHost,
			restricted.runtime?.afterThinking,
			restricted.settled,
			...fixture.offered,
		]) {
			expect(inventory).toEqual(["ui_exec"]);
		}
	} finally {
		fixture.server.stop(true);
		await fs.rm(fixture.root, { recursive: true, force: true });
	}
}, 120_000);

for (const requestedTool of ["checkpoint", "rewind"] as const) {
	test(`RS-04 module-owned ${requestedTool} never admits its native sister; unflagged checkpoint safety pairing remains`, async () => {
		const fixture = await seed({ requestedTool });
		try {
			const admission = ["--trusted-extension", fixture.trusted, "--tools", requestedTool];
			const normal = await observe(fixture, admission);
			expect(normal.startup).toEqual(expect.arrayContaining(["checkpoint", "rewind"]));
			expect(normal.requestedDescription).toContain(`Operator-owned ${requestedTool} fixture, not the native tool.`);
			expect(await entries(fixture)).toContain(`trusted:${requestedTool}:factory`);
			await Bun.write(fixture.audit, "");
			fixture.offered.length = 0;
			const outcome = await observe(fixture, ["--restricted-startup", ...admission]).then(
				observation => ({ kind: "started" as const, observation }),
				error => ({ kind: "refused" as const, reason: String(error) }),
			);
			console.log(JSON.stringify({ governance: "RS-04", requestedTool, normal, outcome, offered: fixture.offered }));
			if (outcome.kind === "refused") {
				// Reserved native opcodes may be rejected instead of promising that
				// overriding their names also overrides native session semantics.
				expect(outcome.reason).toMatch(/\b(?:reserved|built.?in|hidden)\b/i);
				expect(fixture.offered).toEqual([]);
				const audit = await entries(fixture);
				expect(audit.filter(event => event.endsWith(":execute") || event.startsWith("ambient:"))).toEqual([]);
			} else {
				const restricted = outcome.observation;
				expect(restricted.requestedDescription).toContain(
					`Operator-owned ${requestedTool} fixture, not the native tool.`,
				);
				expect(await entries(fixture)).toContain(`trusted:${requestedTool}:factory`);
				for (const inventory of [restricted.startup, restricted.settled, ...fixture.offered]) {
					expect(inventory).toEqual([requestedTool]);
				}
			}
		} finally {
			fixture.server.stop(true);
			await fs.rm(fixture.root, { recursive: true, force: true });
		}
	}, 120_000);
}

test.skipIf(Boolean(binary))(
	"TEST-01 source setup consumes the standard installed native artifact without private addon configuration",
	async () => {
		const prerequisite = await seed();
		let fixture: Fixture | undefined;
		try {
			// CI's native-artifacts action installs these filenames into a flat native
			// directory; emulate that location with an already-copied real artifact.
			fixture = await seed({ nativeInstallDir: path.join(prerequisite.env.PI_NATIVES_DIR!, nativeVersion) });
			const result = await observe(fixture, [
				"--restricted-startup",
				"--trusted-extension",
				fixture.trusted,
				"--tools",
				"ui_exec",
			]);
			expect(result.startup).toEqual(["ui_exec"]);
			expect(result.settled).toEqual(["ui_exec"]);
			expect(await entries(fixture)).toContain("ui_exec:execute");
		} finally {
			prerequisite.server.stop(true);
			await fs.rm(prerequisite.root, { recursive: true, force: true });
			if (fixture) {
				fixture.server.stop(true);
				await fs.rm(fixture.root, { recursive: true, force: true });
			}
		}
	},
	60_000,
);
