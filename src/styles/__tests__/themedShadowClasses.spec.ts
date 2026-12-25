/**
 * Tailwind copies a `--shadow-*` token's `@theme` value into its `shadow-*` class, so `:root.light` never
 * reaches the class. A token Light overrides has to be read with `var()`, as the `daw-*` utilities do.
 */

import { readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { lightDeclarations } from '../testing/themeTokens';

const sourceRoot = resolve(process.cwd(), 'src');

const themedShadows = [...lightDeclarations.keys()].flatMap((name) =>
    name.startsWith('--shadow-') ? [name.slice('--'.length)] : []
);

const themedShadowClass = new RegExp(`(?<![\\w-])(?:${themedShadows.join('|')})(?![\\w-])`, 'u');

const styledEntries = readdirSync(sourceRoot, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile() && /\.(?:css|tsx?)$/u.test(entry.name)
);

const sourceFiles = styledEntries
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.includes('__tests__'));

// Reading is what takes the time here, so the files are read this many at a time.
const READS_AT_ONCE = 64;

/** The path, if its text uses a themed shadow class. Every such class holds `shadow-`, which bytes can show. */
async function userOfThemedShadow(path: string): Promise<string[]> {
    const bytes = await readFile(path);
    return bytes.includes('shadow-') && themedShadowClass.test(bytes.toString('utf8')) ? [path] : [];
}

async function usersOfThemedShadows(): Promise<string[]> {
    const users: string[] = [];
    for (let start = 0; start < sourceFiles.length; start += READS_AT_ONCE) {
        const batch = sourceFiles.slice(start, start + READS_AT_ONCE);
        const found = await Promise.all(batch.map(userOfThemedShadow));
        users.push(...found.flat());
    }
    return users;
}

describe('shadow classes', () => {
    it('reads the shadow tokens Light overrides', () => {
        expect(themedShadows).toContain('shadow-recess');
    });

    it('are not used for a token Light overrides', async () => {
        const users = await usersOfThemedShadows();

        expect(users.map((path) => path.slice(sourceRoot.length + 1))).toEqual([]);
    });
});
