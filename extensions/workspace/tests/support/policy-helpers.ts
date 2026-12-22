import {
	evaluatePathAccess,
	extractAgentBrowserWriteTargets,
	extractAgentDesktopWriteTargets,
	normalizeAgentDesktopCwd,
	resolveLiteralPath,
} from "../../policy.ts";

/** Filters resolved or literal candidate paths to those `evaluatePathAccess` treats as external. */
export function filterExternalPaths(targetPaths: readonly string[], cwd: string): string[] {
	const external: string[] = [];
	for (const targetPath of targetPaths) {
		const check = evaluatePathAccess({ targetPath, cwd, literal: true });
		if (!check.allowed) {
			external.push(check.resolvedPath);
		}
	}
	return [...new Set(external)];
}

/** Collects external paths from `extractAgentBrowserWriteTargets` + optional `cwd` + `evaluatePathAccess`. */
export function agentBrowserExternalPaths(
	argv: readonly string[],
	projectCwd: string,
	rawCwd?: string,
): string[] {
	const hasCwd = typeof rawCwd === "string" && rawCwd.length > 0;
	const targetCwd = hasCwd ? resolveLiteralPath(rawCwd, projectCwd) : projectCwd;
	const targets = [...(hasCwd ? [rawCwd] : []), ...extractAgentBrowserWriteTargets(argv, targetCwd)];
	return filterExternalPaths(targets, projectCwd);
}

/** Collects external paths from `extractAgentDesktopWriteTargets` + normalized `cwd` + `evaluatePathAccess`. */
export function agentDesktopExternalPaths(
	argv: readonly string[],
	projectCwd: string,
	rawCwd?: string,
): string[] {
	const normalizedCwd = normalizeAgentDesktopCwd(rawCwd);
	const targetCwd = normalizedCwd ? resolveLiteralPath(normalizedCwd, projectCwd) : projectCwd;
	return filterExternalPaths(extractAgentDesktopWriteTargets(argv, targetCwd), projectCwd);
}
