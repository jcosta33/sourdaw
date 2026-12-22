import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { eslintEnvironment } from '../runLint.ts';

const PEAK_LINE = /^lint: eslint peak heap (\d+) MiB of (\d+) MiB \(peak resident memory (\d+) MiB\)$/gm;
const ESLINT_BIN = 'node_modules/eslint/bin/eslint.js';

function runUnderLintEnvironment(script: string, source: string, nodeArgs: string[] = []) {
    const root = mkdtempSync(join(tmpdir(), 'peak-heap-'));
    try {
        const directory = join(root, '.agents/worktrees/eslint heap');
        const file = join(directory, script);
        mkdirSync(join(file, '..'), { recursive: true });
        writeFileSync(file, source);
        const result = spawnSync(process.execPath, [...nodeArgs, file], {
            cwd: directory,
            encoding: 'utf8',
            env: eslintEnvironment({ ...process.env, NODE_OPTIONS: '--max-old-space-size=512' }),
        });
        const reports = Array.from(result.stdout.matchAll(PEAK_LINE), (match) => ({
            peak: Number(match[1]),
            limit: Number(match[2]),
            resident: Number(match[3]),
        }));
        return { ...result, reports };
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

describe('eslint peak heap report', () => {
    it('prints one line under the ancestor ceiling and keeps the exit code, workers included', () => {
        const result = runUnderLintEnvironment(
            ESLINT_BIN,
            `const { Worker } = require('node:worker_threads');
new Worker('0;', { eval: true });
process.exitCode = 3;
`
        );

        expect(result.status, result.stderr).toBe(3);
        expect(result.reports).toHaveLength(1);
        expect(result.reports[0]?.peak).toBeGreaterThan(0);
        expect(result.reports[0]?.limit).toBeGreaterThanOrEqual(512);
        expect(result.reports[0]?.limit).toBeLessThan(1024);
    });

    it('reports the heap held at a major collection after it has been released', () => {
        const result = runUnderLintEnvironment(
            ESLINT_BIN,
            `let held = Array.from({ length: 160 }, (_, index) => new Array(131072).fill(index));
globalThis.gc();
setTimeout(() => {
    held = undefined;
    globalThis.gc();
}, 100);
`,
            ['--expose-gc']
        );

        expect(result.status, result.stderr).toBe(0);
        expect(result.reports).toHaveLength(1);
        expect(result.reports[0]?.peak).toBeGreaterThan(150);
    });

    it('keeps a spike released before any sample in the resident figure', () => {
        const result = runUnderLintEnvironment(
            ESLINT_BIN,
            `let held = Array.from({ length: 160 }, (_, index) => new Array(131072).fill(index));
held = undefined;
globalThis.gc();
`,
            ['--expose-gc']
        );

        expect(result.status, result.stderr).toBe(0);
        expect(result.reports).toHaveLength(1);
        expect(result.reports[0]?.resident).toBeGreaterThan(150);
    });

    it('stays silent in a process that is not the ESLint bin, whatever its path mentions', () => {
        const result = runUnderLintEnvironment('tool.js', `console.log('ran');\n`);

        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe('ran\n');
    });
});
