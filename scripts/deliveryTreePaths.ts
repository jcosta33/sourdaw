import { realpathSync, statSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, sep } from 'node:path';

function missingPath(error: unknown): boolean {
    return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}
export function canonical(path: string): string {
    const { root } = parse(path);
    let resolved = root;
    for (const component of path.slice(root.length).split(/[\\/]+/u)) {
        if (component === '' || component === '.') {
            continue;
        }
        if (component === '..') {
            resolved = dirname(resolved);
            continue;
        }
        const candidate = join(resolved, component);
        try {
            resolved = realpathSync(candidate);
        } catch (error: unknown) {
            if (!missingPath(error)) {
                throw error;
            }
            resolved = candidate;
        }
    }
    return resolved;
}
export function statOf(path: string): Stats | undefined {
    try {
        return statSync(path);
    } catch (error: unknown) {
        if (!missingPath(error)) {
            throw error;
        }
        return undefined;
    }
}
export function identity(path: string): string | undefined {
    const info = statOf(path);
    return info === undefined ? undefined : `${String(info.dev)}:${String(info.ino)}`;
}
export function contains(root: string, path: string): boolean {
    const offset = relative(root, path);
    return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}
