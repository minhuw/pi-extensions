export interface TreeScanResult { sizeBytes: number; repositories: string[]; gitMarkers: string[] }
export function scanTreeSync(base: string, root: string, fsOps?: {
	lstatSync: (file: string) => { dev: number | bigint; isDirectory(): boolean; isFile(): boolean; size: number };
	readdirSync: (dir: string) => string[];
}): TreeScanResult;
