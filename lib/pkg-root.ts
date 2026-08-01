// Shared package-root resolver. Extensions and capabilities that ship files
// in this package (the instruction book, skills, bin scripts, install hooks)
// resolve them relative to the package root — the directory whose
// `package.json` carries the `pi` manifest field — instead of `~/.pi/agent`,
// so a `pi install git:` / npm install works with zero file copying. That
// manifest ships with every install (pi reads it for the extension globs),
// so no separate marker file is needed.
//
// pi loads .ts extensions via jiti, which preserves `import.meta.url` as the
// real source path, so walking up from THIS file finds the marker no matter
// where the package was installed.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function isPkgRoot(dir: string): boolean {
	try {
		const manifest = JSON.parse(
			readFileSync(join(dir, "package.json"), "utf8"),
		);
		return (
			manifest !== null && typeof manifest === "object" && "pi" in manifest
		);
	} catch {
		return false;
	}
}

function thisDir(): string | null {
	try {
		return dirname(fileURLToPath(import.meta.url));
	} catch {
		return null;
	}
}

/** Walk up from `start` (default: this module's dir) to the nearest dir whose
 * package.json has a `pi` field. Returns null if not found (e.g. running
 * outside a packaged install). */
export function pkgRoot(start?: string): string | null {
	let dir = start ?? thisDir();
	if (!dir) return null;
	for (;;) {
		if (isPkgRoot(dir)) return dir;
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Read a file relative to the package root, or null if missing/no root. */
export function readPkgFile(rel: string): string | null {
	const root = pkgRoot();
	if (!root) return null;
	try {
		return readFileSync(join(root, rel), "utf8");
	} catch {
		return null;
	}
}
