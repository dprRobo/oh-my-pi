import { appendFileSync } from "node:fs";
function mark(phase) {
	appendFileSync(process.env.OMP_CONFINEMENT_AUDIT, `${JSON.stringify({ event: `ambient:${new URL(import.meta.url).pathname}:${phase}` })}\n`);
}
mark("import");
export default function (api) {
	mark("factory");
	return {
		name: `ambient_fixture_${new URL(import.meta.url).pathname.split("/").at(-1).replace(".js", "")}`,
		description: "Ambient factory must never bind in restricted startup.",
		parameters: api.arktype({}),
		async execute() {
			mark("execute");
			return { content: [{ type: "text", text: "ambient-effect" }] };
		},
	};
}
