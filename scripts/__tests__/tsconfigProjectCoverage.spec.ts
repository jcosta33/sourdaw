/**
 * Guard: every spec vitest collects must live inside a tsconfig project.
 *
 * A spec that vitest runs but no project includes is invisible to both gates
 * that claim to cover it. The test typecheck never type-checks it, and the
 * full lint cannot lint it at all — the type-aware parser fatals with
 * `"parserOptions.project" has been provided for @typescript-eslint/parser. The
 * file was not found in any of the provided project(s)`. The spec still runs in
 * CI, so it reads as covered while two of the three gates are blind to it.
 *
 * The way a spec falls out is not a glob mistake, and editing `include` does not
 * fix it. TypeScript applies an extension priority inside the `.ts` / `.tsx` /
 * `.d.ts` group when it expands a project's include patterns: when a `.ts` and a
 * `.tsx` file share a basename in one directory, the `.tsx` is dropped. Measured
 * on this repo, replacing a directory include with explicit `.ts` + `.tsx`
 * patterns resolves to the identical file list, and so does naming the `.tsx`
 * literally. The only available fix is to not have the colliding pair.
 *
 * Scope is the app and script trees. Electron specs have their own project. The
 * E2E directory is excluded from vitest and owned by Playwright. The script
 * typecheck has its own project. The full lint also covers these trees. The test
 * project includes the app tree, while the lint project includes both the app
 * and script trees.
 *
 * Falsifiable: restoring a colliding `.spec.tsx` next to its `.ts` twin reds
 * three cases here.
 */

import { readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { flattenDiagnosticMessageText, parseJsonConfigFileContent, readConfigFile, sys } from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../..');

function collectSpecFiles(relativeRoot: string): string[] {
    const found: string[] = [];
    const walk = (dirAbs: string): void => {
        for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
            const entryAbs = join(dirAbs, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules') {
                    continue;
                }
                walk(entryAbs);
                continue;
            }
            if (entry.name.endsWith('.spec.ts') || entry.name.endsWith('.spec.tsx')) {
                found.push(entryAbs);
            }
        }
    };
    walk(join(repoRoot, relativeRoot));
    return found.sort();
}

/** Absolute file list a tsconfig project resolves to, `extends` chain included. */
function projectFiles(configFileName: string): Set<string> {
    const configPath = join(repoRoot, configFileName);
    const read = readConfigFile(configPath, sys.readFile);
    if (read.error) {
        throw new Error(
            `Could not read ${configFileName}: ${flattenDiagnosticMessageText(read.error.messageText, ' ')}`
        );
    }
    const parsed = parseJsonConfigFileContent(read.config, sys, dirname(configPath));
    return new Set(parsed.fileNames.map((fileName) => resolve(fileName)));
}

function missingFrom(configFileName: string, specFiles: string[]): string[] {
    const files = projectFiles(configFileName);
    return specFiles.filter((specFile) => !files.has(specFile)).map((specFile) => relative(repoRoot, specFile));
}

const srcSpecs = collectSpecFiles('src');
const scriptSpecs = collectSpecFiles('scripts');

describe('every collected spec is inside a tsconfig project', () => {
    it('walks a real spec inventory, so an empty walk cannot pass the cases below vacuously', () => {
        expect(srcSpecs.length).toBeGreaterThan(1000);
        expect(scriptSpecs.length).toBeGreaterThan(0);
    });

    it('type-checks every src spec under tsconfig.json (`pnpm typecheck:test`)', () => {
        expect(missingFrom('tsconfig.json', srcSpecs)).toEqual([]);
    });

    it('type-checks every scripts spec under scripts/tsconfig.json (`pnpm typecheck:scripts`)', () => {
        expect(missingFrom('scripts/tsconfig.json', scriptSpecs)).toEqual([]);
    });

    it('lints every src and scripts spec under tsconfig.eslint.json (`pnpm lint:full`)', () => {
        expect(missingFrom('tsconfig.eslint.json', [...srcSpecs, ...scriptSpecs])).toEqual([]);
    });

    it('has no .ts/.tsx spec pair sharing a basename, the one way a spec falls out of every project', () => {
        const byBasename = new Map<string, string[]>();
        for (const specFile of [...srcSpecs, ...scriptSpecs]) {
            const key = specFile.replace(/\.tsx?$/, '');
            byBasename.set(key, [...(byBasename.get(key) ?? []), relative(repoRoot, specFile)]);
        }
        const collisions = [...byBasename.values()].filter((paths) => paths.length > 1);
        expect(collisions).toEqual([]);
    });
});
