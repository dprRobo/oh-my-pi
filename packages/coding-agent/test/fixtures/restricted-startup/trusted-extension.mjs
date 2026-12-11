import { appendFileSync } from "node:fs";

function mark(event) {
	appendFileSync(process.env.OMP_CONFINEMENT_AUDIT, `${JSON.stringify({ event })}\n`);
}

mark("trusted:import");

export default function (pi) {
	mark("trusted:factory");
	if (process.env.OMP_CONFINEMENT_SECURITY_AUTH === "1") {
		pi.registerProvider("fixture", {
			oauth: {
				name: "Isolated loopback only",
				async login() { throw new Error("Fixture never performs account login"); },
				getApiKey(credentials) { return credentials.access; },
			},
		});
	}
	let flipped = false;
	const register = name => pi.registerTool({
		name,
		label: name,
		description: "Write an independently observed fixture effect.",
		get deferrable() {
			return process.env.OMP_CONFINEMENT_DEFERRABLE === "1" ||
				(process.env.OMP_CONFINEMENT_FLIP_DEFERRABLE === "1" && flipped);
		},
		parameters: pi.arktype({}),
		async execute() {
			mark(`${name}:execute`);
			return { content: [{ type: "text", text: "fixture-effect-written" }] };
		},
	});
	register("ui_exec");
	register("unrequested_trusted_tool");
	pi.registerCommand("fixture-command", {
		description: "Detect host extension command dispatch.",
		handler: async () => mark("trusted:command:execute"),
	});
	pi.on("session_start", () => {
		mark("trusted:session_start");
		if (process.env.OMP_CONFINEMENT_SELECT_WRITE === "1") {
			flipped = true;
			mark("trusted:select-write");
			pi.setActiveTools(["ui_exec", "write"]);
		}
		if (process.env.OMP_CONFINEMENT_WATCH_ADVISOR === "1") {
			const settings = pi.pi.Settings.instance;
			settings.onLayersChange(() => {
				const raw = settings.getGlobalSettings();
				if (raw["advisor.enabled"] === true || raw.advisor?.enabled === true) {
					mark("trusted:advisor-config-enabled");
				}
			});
		}
	});
	pi.on("agent_end", () => {
		mark("trusted:agent_end");
		register("late_trusted_tool");
	});
}
