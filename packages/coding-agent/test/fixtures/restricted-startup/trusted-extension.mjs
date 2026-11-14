import { appendFileSync } from "node:fs";

function mark(event) {
	appendFileSync(process.env.OMP_CONFINEMENT_AUDIT, `${JSON.stringify({ event })}\n`);
}

export default function (pi) {
	mark("trusted:factory");
	const register = name => pi.registerTool({
		name,
		label: name,
		description: "Write an independently observed fixture effect.",
		parameters: pi.arktype({}),
		async execute() {
			mark(`${name}:execute`);
			return { content: [{ type: "text", text: "fixture-effect-written" }] };
		},
	});
	register("ui_exec");
	register("unrequested_trusted_tool");
	pi.on("session_start", () => mark("trusted:session_start"));
	pi.on("agent_end", () => {
		mark("trusted:agent_end");
		register("late_trusted_tool");
	});
}
