import { readFileSync } from 'node:fs';
import { basename, dirname, extname, resolve, sep } from 'node:path';

const IMPORT = /^@import\s+(['"])([^'"]+)\1[^\n]*;[ \t]*\r?\n?/gmu;

/**
 * Compose a stylesheet entry from imports inside its sibling partial directory, leaving every
 * other import untouched.
 */
export function readStylesheet(path: string): string {
    const entry = resolve(process.cwd(), path);
    const partialDirectory = resolve(dirname(entry), basename(entry, extname(entry)));
    return expand(entry, partialDirectory, new Set<string>());
}

function expand(path: string, partialDirectory: string, active: Set<string>): string {
    if (active.has(path)) {
        throw new Error(`Circular stylesheet import: ${path}`);
    }

    active.add(path);
    try {
        const source = readFileSync(path, 'utf8');
        return source.replaceAll(IMPORT, (match, _quote: string, request: string) => {
            const target = resolve(dirname(path), request);
            if (!target.startsWith(`${partialDirectory}${sep}`)) {
                return match;
            }
            return expand(target, partialDirectory, active);
        });
    } finally {
        active.delete(path);
    }
}
