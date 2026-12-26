/**
 * Tailwind copies a `--shadow-*` token's `@theme` value into its `shadow-*` class, so `:root.light` never
 * reaches the class. A token Light overrides has to be read with `var()`, as the `daw-*` utilities do.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { lightDeclarations } from '../testing/themeTokens';

const sourceRoot = resolve(process.cwd(), 'src');
const repoRoot = resolve(sourceRoot, '..');

const themedShadows = [...lightDeclarations.keys()].flatMap((name) =>
    name.startsWith('--shadow-') ? [name.slice('--'.length)] : []
);

const themedShadowClass = new RegExp(`(?<![\\w-])(?:${themedShadows.join('|')})(?![\\w-])`, 'u');

/** The source files that mention `shadow-`, from one git search over the tree instead of a walk that reads every file. */
const sourceFilesMentioningShadow = (): string[] => {
    const search = ['grep', '-l', '-z', '-F', '--color=never', '--untracked', '--no-recurse-submodules'];
    const listing = execFileSync('git', [...search, '-e', 'shadow-', '--', 'src'], {
        cwd: repoRoot,
        encoding: 'utf8',
    });
    return listing
        .split('\0')
        .filter((path) => /\.(?:css|tsx?)$/u.test(path) && !path.includes('__tests__'))
        .map((path) => resolve(repoRoot, path));
};

const sourceFiles = sourceFilesMentioningShadow();

/** The path, if its text uses a themed shadow class. */
const userOfThemedShadow = (path: string): string[] =>
    themedShadowClass.test(readFileSync(path, 'utf8')) ? [path] : [];

describe('shadow classes', () => {
    it('reads the shadow tokens Light overrides', () => {
        expect(themedShadows).toContain('shadow-recess');
    });

    it('are not used for a token Light overrides', () => {
        const users = sourceFiles.flatMap(userOfThemedShadow);

        expect(users.map((path) => path.slice(sourceRoot.length + 1))).toEqual([]);
    });
});
