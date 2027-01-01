import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

// The focus colour reaches 3:1 on the dark surfaces only at full strength (docs/design-system.md), so a ring or
// outline drawn in it takes no opacity. A variant such as focus-visible: sits before the match and hides nothing.
const FOCUS_UTILITY = String.raw`(?:ring|inset-ring|outline)`;
const FOCUS_TOKEN = String.raw`(?:border-focus|ring)`;
// The theme name (ring-ring) or the CSS variable behind it, as ring-(--color-ring) or ring-[var(--color-ring)].
const FOCUS_COLOUR = String.raw`(?:${FOCUS_TOKEN}|\(--color-${FOCUS_TOKEN}\)|\[var\(--color-${FOCUS_TOKEN}\)\])`;
// A number other than the full-strength 100, or a bracketed or variable value.
const OPACITY_MODIFIER = String.raw`\/(?:(?!100(?![\d.]))\d+(?:\.\d+)?|\[[^\]]+\]|\([^)]+\))`;
const FADED_FOCUS_PATTERN = new RegExp(String.raw`(?<![\w-])${FOCUS_UTILITY}-${FOCUS_COLOUR}${OPACITY_MODIFIER}`, 'u');

const SRC_ROOT = join(import.meta.dirname, '..', '..', '..');
const REPO_ROOT = join(SRC_ROOT, '..');

const isProductSourceFile = (path: string): boolean =>
    /\.(?:tsx?|css)$/u.test(path) && !/\.(?:spec|test)\.tsx?$/u.test(path) && !path.split('/').includes('__tests__');

/** The product files that mention a ring or an outline: one git grep over the tree instead of a walk that reads every file. */
const ringOrOutlineFiles = (): string[] => {
    const search = ['grep', '-l', '-z', '-F', '--color=never', '--untracked', '--no-recurse-submodules'];
    const listing = execFileSync('git', [...search, '-e', 'ring-', '-e', 'outline-', '--', 'src'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    return listing
        .split('\0')
        .filter((path) => path !== '' && isProductSourceFile(path))
        .map((path) => join(REPO_ROOT, path));
};

/** Each line of a file that draws a faded focus ring or outline, named by file and line number. */
const fadedFocusLinesIn = (file: string): string[] => {
    const violations: string[] = [];
    const lines = readFileSync(file, 'utf8').split('\n');

    for (const [index, line] of lines.entries()) {
        const match = FADED_FOCUS_PATTERN.exec(line);
        if (match) {
            violations.push(`${relative(SRC_ROOT, file)}:${index + 1}: ${match[0]}`);
        }
    }

    return violations;
};

describe('focus rings and outlines', () => {
    it.each([
        'ring-ring/50',
        'ring-border-focus/70',
        'outline-ring/50',
        'outline-border-focus/70',
        'focus-visible:ring-border-focus/70',
        'focus:ring-ring/50',
        'peer-focus-visible:ring-ring/50',
        'group-focus-within/row:outline-border-focus/70',
        'inset-ring-ring/50',
        'ring-(--color-ring)/50',
        'outline-(--color-border-focus)/50',
        'ring-[var(--color-border-focus)]/50',
        'ring-ring/[0.5]',
        'ring-ring/(--fade)',
    ])('detects %s as faded', (className) => {
        expect(FADED_FOCUS_PATTERN.test(`className="${className}"`)).toBe(true);
    });

    it.each([
        'bg-ring/40',
        'ring-lit/40',
        'ring-border-focus',
        'ring-ring',
        'inset-ring-ring',
        'ring-(--color-ring)',
        'ring-[var(--color-ring)]',
        'ring-ring/100',
        'focus-visible:ring-ring',
        'border-border-focus/70',
    ])('lets %s pass', (className) => {
        expect(FADED_FOCUS_PATTERN.test(`className="${className}"`)).toBe(false);
    });

    it('finds no product line that draws a faded focus ring or outline', () => {
        const files = ringOrOutlineFiles();

        expect(files.length).toBeGreaterThan(0);
        expect(files.flatMap(fadedFocusLinesIn)).toEqual([]);
    });
});
