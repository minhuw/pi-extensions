import type { SandboxPolicy } from "../../../sandbox-contract.ts";
import { containsPath } from "../../policy.ts";

/** Whether the kernel profile lets a command write `file`. The deepest matching rule decides, and read-only wins ties. */
export function profileAllows({ writableDirectories, writableFiles, readOnly }: SandboxPolicy, file: string): boolean {
	const deepest = (rules: string[]) => Math.max(-1, ...rules.map((rule) => rule.length));
	const covering = (dirs: string[]) => dirs.filter((dir) => containsPath(dir, file));
	return deepest([...covering(writableDirectories), ...writableFiles.filter((exact) => exact === file)]) > deepest(covering(readOnly));
}
