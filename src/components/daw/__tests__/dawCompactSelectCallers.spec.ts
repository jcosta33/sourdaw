import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

// A DawCompactSelect draws its own surface. A caller that adds a surface utility puts a second background,
// border and shadow on top of it, which is how the chevron and the edge went wrong before.
const SURFACE_CLASS_PATTERN =
    /(?<![\w-])(?:daw-(?:recess|flush|inset-surface|panel-surface|display-surface|readout-well|analysis-card|empty-state-surface|control-strip|floating-surface|header-band|scrollbar-thumb|key|key-on|key-hover)|toaster-window)(?![\w-])/u;

// A Tailwind surface utility on the select itself: a border, background, corner radius or shadow. A variant
// such as focus-visible:ring-1 or hover:bg-accent has a ':' in its token and is not a surface.
const SURFACE_UTILITY_PATTERN = /^(?:border(?:-|$)|bg-|rounded(?:-|$)|shadow(?:-|$))/u;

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

/** True when the tag carries a surface utility as a plain class token, not as a variant of one. */
const hasSurfaceUtility = (tag: string): boolean =>
    tag.split(/[\s"'`{}(),]+/u).some((token) => !token.includes(':') && SURFACE_UTILITY_PATTERN.test(token));

/** Whether a select tag adds a surface, either a daw surface class or a Tailwind border, background, radius or shadow. */
const addsSurface = (tag: string): boolean => SURFACE_CLASS_PATTERN.test(tag) || hasSurfaceUtility(tag);

/** Each caller tag that puts a surface class on DawCompactSelect, named by its file. */
const surfaceViolationsIn = (files: readonly string[]): string[] =>
    files.flatMap((file) =>
        selectTagsIn(readFileSync(file, 'utf8'))
            .filter(addsSurface)
            .map((tag) => `${relative(SRC_ROOT, file)}: ${tag.replaceAll(/\s+/gu, ' ').slice(0, 120)}`)
    );

describe('DawCompactSelect callers', () => {
    it('detects a surface class put on a select tag', () => {
        const planted = '<DawCompactSelect className="daw-inset-surface text-foreground" onChange={() => run()}>';

        expect(selectTagsIn(planted)).toHaveLength(1);
        expect(addsSurface(selectTagsIn(planted)[0] ?? '')).toBe(true);
    });

    it.each([
        ['a border', '<DawCompactSelect className="border-border/60 text-foreground">'],
        ['a border colour', '<DawCompactSelect className="border border-border/30 text-foreground">'],
        ['a background', '<DawCompactSelect className="bg-surface-base text-foreground">'],
        ['a corner radius', '<DawCompactSelect className="rounded px-2 text-foreground">'],
        ['a shadow', '<DawCompactSelect className="shadow-sm text-foreground">'],
        ['a toaster window surface', '<DawCompactSelect className="toaster-window text-foreground">'],
    ])('detects %s put on a select tag', (_label, planted) => {
        expect(selectTagsIn(planted)).toHaveLength(1);
        expect(addsSurface(selectTagsIn(planted)[0] ?? '')).toBe(true);
    });

    it('lets a plain select tag, with an arrow in its handler, pass', () => {
        const plain = '<DawCompactSelect className="text-foreground" onChange={(e) => set(e.target.value)}>';

        expect(addsSurface(selectTagsIn(plain)[0] ?? '')).toBe(false);
    });

    it('lets focus-visible and hover variants of surface utilities pass', () => {
        const variants =
            '<DawCompactSelect className="focus-visible:ring-1 focus-visible:ring-ring hover:bg-accent text-foreground">';

        expect(addsSurface(selectTagsIn(variants)[0] ?? '')).toBe(false);
    });

    it('ignores a surface class on an element that wraps the select', () => {
        const wrapper = '<div className="rounded border bg-surface-base"><DawCompactSelect className="w-full">';

        expect(selectTagsIn(wrapper)).toEqual(['<DawCompactSelect className="w-full">']);
        expect(addsSurface(selectTagsIn(wrapper)[0] ?? '')).toBe(false);
    });

    // It runs git over the working tree and reads each caller, which can outlast the default limit on a busy machine.
    it('finds no caller that adds a surface class to DawCompactSelect', { timeout: 30_000 }, () => {
        const callers = selectCallerFiles();

        expect(callers.length).toBeGreaterThan(0);
        expect(surfaceViolationsIn(callers)).toEqual([]);
    });
});
