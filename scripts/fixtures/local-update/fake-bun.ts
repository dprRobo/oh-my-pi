/** Orchestration double only: never evidence that a real binary confines startup. */
import * as fs from "node:fs/promises";
import * as path from "node:path";

const args = process.argv.slice(2);
const audit = process.env.OMP_UPDATE_FIXTURE_AUDIT;
if (!audit) throw new Error("Missing updater fixture audit");
await fs.appendFile(
	audit,
	`${JSON.stringify({ args, cwd: process.cwd(), binary: process.env.OMP_TEST_BINARY, sha256: process.env.OMP_TEST_BINARY_SHA256 })}\n`,
);
if (args[0] === "install" || args.join(" ") === "run build:native") process.exit(0);
if (args.join(" ") === "--cwd=packages/coding-agent run build") {
	if (process.env.OMP_UPDATE_FIXTURE_FAILURE === "build") process.exit(31);
	const binary = path.join(process.cwd(), "packages/coding-agent/dist/omp");
	await Bun.write(binary, "#!/bin/sh\nexit 0\n");
	await fs.chmod(binary, 0o755);
	process.exit(0);
}
if (args[0] === "test") {
	const binary = process.env.OMP_TEST_BINARY;
	if (!binary || !path.isAbsolute(binary)) throw new Error("Marker must receive the exact absolute candidate binary");
	if (
		Bun.CryptoHasher.hash("sha256", await Bun.file(binary).arrayBuffer(), "hex") !==
		process.env.OMP_TEST_BINARY_SHA256
	) {
		throw new Error("Marker binary digest does not match candidate bytes");
	}
	if (!args[1]?.endsWith("/packages/coding-agent/test/cli-restricted-startup.test.ts"))
		throw new Error("Wrong marker suite");
	process.exit(process.env.OMP_UPDATE_FIXTURE_FAILURE === "marker" ? 32 : 0);
}
throw new Error(`Unexpected updater command: ${JSON.stringify(args)}`);
