export function parseTestScript(command: string) {
	const testSteps = command.split("&&").map((step) => step.trim());
	for (const step of testSteps) {
		const [tool, action, ...vitestTargets] = step.split(/\s+/);
		if (tool === "vitest" && action === "run") return { testSteps, vitestTargets };
	}
	return { testSteps, vitestTargets: [] };
}
