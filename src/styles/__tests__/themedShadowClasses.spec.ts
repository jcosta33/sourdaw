/**
 * Tailwind writes a theme shadow's declared value into `shadow-<name>`, so a token that the light theme
 * redefines keeps its dark value there. Such a token is read through its variable instead.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { compile } from 'tailwindcss';
import { describe, expect, it } from 'vitest';

import { darkDeclarations, lightDeclarations } from '../testing/themeTokens';

const sourceRoot = resolve(process.cwd(), 'src');

const themedShadows = Array.from(lightDeclarations.keys())
    .filter((token) => token.startsWith('--shadow-') && darkDeclarations.has(token))
    .map((token) => token.slice('--shadow-'.length));

/** The plain classes in `text` that name one of the shadows, with or without variants and modifiers. */
function bakedShadowClasses(text: string, names: readonly string[]): string[] {
    const plainClass = new RegExp(`(?<![\\w-])shadow-(?:${names.join('|')})(?![\\w-])`, 'gu');
    return Array.from(text.matchAll(plainClass), (match) => match[0]);
}

// Specs and the helpers that read styles for them name these classes and draw nothing.
function isTestCode(path: string): boolean {
    return path.split('/').includes('__tests__') || path.startsWith('styles/testing/');
}

function listProductionSources(): string[] {
    const files = readdirSync(sourceRoot, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
    const sourcePaths = files.map((file) =>
        relative(sourceRoot, join(file.parentPath, file.name)).split(sep).join('/')
    );
    return sourcePaths.filter((path) => /\.(?:ts|tsx|css)$/u.test(path) && !isTestCode(path));
}

// Reading is what takes the time here, so the files are read this many at a time.
const READS_AT_ONCE = 64;

/** Each themed shadow class a file uses, named with the file. Every such class holds `shadow-`, which bytes can show. */
async function bakedShadowUses(path: string): Promise<string[]> {
    const bytes = await readFile(join(sourceRoot, path));
    if (!bytes.includes('shadow-')) {
        return [];
    }
    return bakedShadowClasses(bytes.toString('utf8'), themedShadows).map((className) => `${path}: ${className}`);
}

async function productionShadowUses(): Promise<string[]> {
    const paths = listProductionSources();
    const uses: string[] = [];
    for (let start = 0; start < paths.length; start += READS_AT_ONCE) {
        const batch = paths.slice(start, start + READS_AT_ONCE);
        const found = await Promise.all(batch.map(bakedShadowUses));
        uses.push(...found.flat());
    }
    return uses;
}

const stylesDirectory = resolve(sourceRoot, 'styles');
const tailwindStylesheet = resolve(process.cwd(), 'node_modules/tailwindcss/index.css');

async function compileClass(className: string): Promise<string> {
    const compiler = await compile(readFileSync(resolve(stylesDirectory, 'main.css'), 'utf8'), {
        base: stylesDirectory,
        loadStylesheet: (id, base) => {
            const path = id === 'tailwindcss' ? tailwindStylesheet : resolve(base, id);
            return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
        },
    });
    return compiler.build([className]);
}

describe('themed shadow classes', () => {
    it('reads the shadow tokens Light overrides', () => {
        expect(themedShadows).toContain('recess');
    });

    it('finds a plain themed shadow class, with variants and modifiers', () => {
        const bad = 'flex shadow-recess hover:shadow-timeline-header [&>span]:shadow-recess/50 !shadow-seam';

        expect(bakedShadowClasses(bad, themedShadows)).toEqual([
            'shadow-recess',
            'shadow-timeline-header',
            'shadow-recess',
            'shadow-seam',
        ]);
    });

    it('passes the forms that keep the variable and the shadows of one value', () => {
        const good =
            'shadow-(--shadow-recess) hover:shadow-(--shadow-timeline-header) shadow-[inset_0_0_2px,var(--shadow-seam)] shadow-elevation-inset inset-shadow-recess';

        expect(bakedShadowClasses(good, themedShadows)).toEqual([]);
    });

    it('keeps the variable in the bracketed list of the track list header', async () => {
        const header = readFileSync(
            join(sourceRoot, 'modules/Arrangement/presentations/views/TrackListHeader.tsx'),
            'utf8'
        );
        const className = /shadow-\[[^\s"']*--shadow-timeline-header[^\s"']*\]/u.exec(header)?.[0] ?? '';

        expect(await compileClass(className)).toContain('var(--shadow-timeline-header)');
    });

    it('leaves no production source with a shadow that stays dark in the light theme', async () => {
        expect(await productionShadowUses()).toEqual([]);
        // A first read of the sources on a loaded machine can take longer than the default limit.
    }, 60_000);
});
