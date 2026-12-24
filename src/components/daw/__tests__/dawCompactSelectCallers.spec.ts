import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

// A DawCompactSelect draws its own surface. A caller that adds a surface utility puts a second background,
// border and shadow on top of it, which is how the chevron and the edge went wrong before.
const SURFACE_CLASS_PATTERN =
    /(?<![\w-])daw-(?:recess|flush|inset-surface|panel-surface|display-surface|readout-well|analysis-card|empty-state-surface|control-strip|floating-surface|header-band|scrollbar-thumb|key|key-on|key-hover)(?![\w-])/u;

const SRC_ROOT = join(import.meta.dirname, '..', '..', '..');
const REPO_ROOT = join(SRC_ROOT, '..');
const SELECT_TAG = '<DawCompactSelect';

/** The text of one opening tag, from `<DawCompactSelect` to the `>` that closes it outside any braces. */
const openingTagAt = (source: string, start: number): string => {
    let depth = 0;
    for (let index = start; index < source.length; index += 1) {
        const char = source[index];
        if (char === '{') {
            depth += 1;
        } else if (char === '}') {
            depth -= 1;
        } else if (char === '>' && depth === 0) {
            return source.slice(start, index + 1);
        }
    }
    throw new Error(`Unclosed <DawCompactSelect at offset ${start}`);
};

/** Each DawCompactSelect opening tag in a source file, with the tag text that carries its className. */
const selectTagsIn = (source: string): string[] => {
    const tags: string[] = [];
    let index = source.indexOf(SELECT_TAG);
    while (index !== -1) {
        tags.push(openingTagAt(source, index));
        index = source.indexOf(SELECT_TAG, index + SELECT_TAG.length);
    }
    return tags;
};

const isCallerSourceFile = (path: string): boolean =>
    /\.tsx?$/u.test(path) && !/\.spec\.tsx?$/u.test(path) && !path.split('/').includes('__tests__');

/** The source files that contain a DawCompactSelect tag: one git grep over the tree instead of a walk that reads every file. */
const selectCallerFiles = (): string[] => {
    const listing = execFileSync('git', ['grep', '-l', '-F', '--untracked', SELECT_TAG, '--', 'src'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
    });
    return listing
        .split('\n')
        .filter((path) => path !== '' && isCallerSourceFile(path))
        .map((path) => join(REPO_ROOT, path));
};

/** Each caller tag that puts a surface class on DawCompactSelect, named by its file. */
const surfaceViolationsIn = (files: readonly string[]): string[] =>
    files.flatMap((file) =>
        selectTagsIn(readFileSync(file, 'utf8'))
            .filter((tag) => SURFACE_CLASS_PATTERN.test(tag))
            .map((tag) => `${relative(SRC_ROOT, file)}: ${tag.replace(/\s+/gu, ' ').slice(0, 120)}`)
    );

describe('DawCompactSelect callers', () => {
    it('detects a surface class put on a select tag', () => {
        const planted = '<DawCompactSelect className="daw-inset-surface rounded" onChange={() => run()}>';

        expect(selectTagsIn(planted)).toHaveLength(1);
        expect(SURFACE_CLASS_PATTERN.test(selectTagsIn(planted)[0] ?? '')).toBe(true);
    });

    it('lets a plain select tag, with an arrow in its handler, pass', () => {
        const plain = '<DawCompactSelect className="text-foreground" onChange={(e) => set(e.target.value)}>';

        expect(SURFACE_CLASS_PATTERN.test(selectTagsIn(plain)[0] ?? '')).toBe(false);
    });

    it('finds no caller that adds a surface class to DawCompactSelect', () => {
        const callers = selectCallerFiles();

        expect(callers.length).toBeGreaterThan(0);
        expect(surfaceViolationsIn(callers)).toEqual([]);
    });
});
