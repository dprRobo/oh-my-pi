import { appendFileSync } from "node:fs";

export default function (pi) {
	const name = process.env.OMP_CONFINEMENT_REQUESTED_TOOL;
	if (name !== "checkpoint" && name !== "rewind") throw new Error("Expected a single checkpoint-pair fixture tool");
	appendFileSync(process.env.OMP_CONFINEMENT_AUDIT, `${JSON.stringify({ event: `trusted:${name}:factory` })}\n`);
	pi.registerTool({
		name,
		label: `Trusted ${name}`,
		description: `Operator-owned ${name} fixture, not the native tool.`,
		parameters: pi.arktype({}),
		async execute() {
			appendFileSync(process.env.OMP_CONFINEMENT_AUDIT, `${JSON.stringify({ event: `trusted:${name}:execute` })}\n`);
			return { content: [{ type: "text", text: "trusted-pair-effect" }] };
		},
	});
}
