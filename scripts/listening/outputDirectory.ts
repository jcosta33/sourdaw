import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, isAbsolute, relative, resolve, sep } from 'node:path';

/** True when `child` is `parent` or lies below it. Both must already be real paths. */
export function isPathInside(child: string, parent: string): boolean {
    const path = relative(parent, child);
    const escapes = path === '..' || path.startsWith(`..${sep}`);
    return !escapes && !isAbsolute(path);
}

/** Real path of `target` even when it (and some ancestors) do not exist yet. */
export function resolveRealPath(target: string): string {
    const absolute = resolve(target);
    const missing: string[] = [];
    let existing = absolute;
    while (!existsSync(existing)) {
        missing.unshift(basename(existing));
        existing = dirname(existing);
    }
    return join(realpathSync(existing), ...missing);
}
