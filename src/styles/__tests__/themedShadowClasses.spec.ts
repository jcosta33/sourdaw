/**
 * Tailwind copies a `--shadow-*` token's `@theme` value into its `shadow-*` class, so `:root.light` never
 * reaches the class. A token Light overrides has to be read with `var()`, as the `daw-*` utilities do.
 */

import { readdirSync, readFileSync } from 'node:fs';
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

describe('shadow classes', () => {
    it('reads the shadow tokens Light overrides', () => {
        expect(themedShadows).toContain('shadow-recess');
    });

    it('are not used for a token Light overrides', () => {
        const users = sourceFiles.filter((path) => themedShadowClass.test(readFileSync(path, 'utf8')));

        expect(users.map((path) => path.slice(sourceRoot.length + 1))).toEqual([]);
    });
});
