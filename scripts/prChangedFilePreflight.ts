#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { parseQualityReport, readQualityBudget, reconcileQualityBudget } from './lintQualityBudget.ts';
import { parseChangedRecords, readCheckoutDiff } from './prValidationScopeCheckout.ts';
import { buildPublicPluginsArgv, expectedPluginFiles, lintThreads } from './runLint.ts';

// Git pathspecs, Prettier and Oxlint interpret metacharacters in target names.
// Leave those names to the existing full validation rather than broadening a target.
const SUPPORTED_PATH = /^(?:src\/.+\.tsx?|(?:scripts|electron|tests\/e2e)\/.+\.ts)$/u;
const UNSAFE_CHARACTERS = '*?[]{}!\\:';

function unsafeTarget(path: string): boolean {
    return [...path].some((character) => {
        const code = character.codePointAt(0)!;
        return code < 32 || code === 127 || code === 0xfffd || UNSAFE_CHARACTERS.includes(character);
    });
}
const MAX_BATCH_BYTES = 16_000;

function changedTargets(root: string, diff: string): string[] {
    if (diff === '') {
        return [];
    }
    const records = parseChangedRecords(diff);
    const targets: string[] = [];
    for (let index = 0; index < records.length; index++) {
        let record = records[index]!;
        if (/^[RC]/u.test(record.status)) {
            record = records[++index]!;
        }
        if (record.status === 'D' || !SUPPORTED_PATH.test(record.path) || unsafeTarget(record.path)) {
            continue;
        }
        if (lstatSync(resolve(root, record.path), { throwIfNoEntry: false })?.isFile()) {
            targets.push(record.path);
        }
    }
    return [...new Set(targets)].sort();
}

function batches(targets: string[]): string[][] {
    const result: string[][] = [];
    let batch: string[] = [];
    let bytes = 0;
    for (const target of targets) {
        const size = Buffer.byteLength(target) + 1;
        if (batch.length > 0 && bytes + size > MAX_BATCH_BYTES) {
            result.push(batch);
            batch = [];
            bytes = 0;
        }
        batch.push(target);
        bytes += size;
    }
    if (batch.length > 0) {
        result.push(batch);
    }
    return result;
}

function run(root: string, args: string[]): void {
    const result = spawnSync('pnpm', args, { cwd: root, stdio: 'inherit' });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(`preflight command failed: ${args[1] ?? 'unknown'}`);
    }
}

function diagnosticText(text: string): string {
    return JSON.stringify(text.slice(0, 240))
        .replaceAll('##[', '\\u0023#[')
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
            return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
        });
}

function formattingSuggestion(root: string, target: string): void {
    let path = root;
    const parts = target.split('/');
    for (const [index, part] of parts.entries()) {
        if (part === '' || part === '.' || part === '..') {
            return;
        }
        path = resolve(path, part);
        const stat = lstatSync(path);
        if (index < parts.length - 1) {
            if (!stat.isDirectory()) {
                return;
            }
        } else if (!stat.isFile() || stat.size > 64 * 1024) {
            return;
        }
    }
    const source = readFileSync(path, 'utf8');
    if (Buffer.byteLength(source) > 64 * 1024) {
        return;
    }
    const require = createRequire(import.meta.url);
    const prettierDirectory = dirname(require.resolve('prettier/package.json', { paths: [root] }));
    const prettier = resolve(prettierDirectory, 'bin/prettier.cjs');
    const result = spawnSync(process.execPath, [prettier, '--stdin-filepath', target], {
        cwd: root,
        input: source,
        encoding: 'utf8',
        maxBuffer: 64 * 1024,
        timeout: 2000,
        killSignal: 'SIGKILL',
    });
    if (result.error || result.status !== 0 || result.signal || result.stdout === source) {
        return;
    }
    const before = source.split('\n');
    const after = result.stdout.split('\n');
    const line = before.findIndex((value, index) => value !== after[index]);
    if (line < 0) {
        return;
    }
    console.error(`Prettier suggestion for ${diagnosticText(target)}, line ${line + 1}`);
    for (const value of before.slice(line, line + 4)) {
        console.error(`  - ${diagnosticText(value)}`);
    }
    for (const value of after.slice(line, line + 4)) {
        console.error(`  + ${diagnosticText(value)}`);
    }
}

function checkFormatting(root: string, batch: string[], budget: { remaining: number }): void {
    const args = ['exec', 'prettier', '--check', '--', ...batch];
    if (process.env.GITHUB_ACTIONS !== 'true') {
        run(root, args);
        return;
    }
    const result = spawnSync('pnpm', args, {
        cwd: root,
        stdio: ['inherit', 'inherit', 'pipe'],
        encoding: 'utf8',
    });
    process.stderr.write(result.stderr ?? '');
    if (result.error) {
        throw result.error;
    }
    if (result.status === 1 && !result.signal) {
        const warnings = new Set(stripVTControlCharacters(result.stderr).split(/\r?\n/u));
        for (const target of batch) {
            if (budget.remaining === 0 || !warnings.has(`[warn] ${target}`)) {
                continue;
            }
            budget.remaining--;
            try {
                formattingSuggestion(root, target);
            } catch {
                console.error('Prettier suggestion unavailable.');
            }
        }
    }
    if (result.status !== 0) {
        throw new Error('preflight command failed: prettier');
    }
}

function checkQuality(root: string, targets: string[]): void {
    const result = spawnSync(
        'pnpm',
        [
            'exec',
            'oxlint',
            '--config=.oxlint-preflight-quality.json',
            '--disable-nested-config',
            '--no-error-on-unmatched-pattern',
            `--threads=${lintThreads()}`,
            '--format=json',
            ...targets,
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }
    );
    if (result.error) {
        throw result.error;
    }
    process.stderr.write(result.stderr);
    if (result.status !== 0 && result.status !== 1) {
        process.stderr.write(result.stdout);
        throw new Error(`preflight quality did not complete: ${result.signal ?? String(result.status)}`);
    }
    let report;
    try {
        report = parseQualityReport(result.stdout, root);
    } catch (error) {
        process.stderr.write(result.stdout);
        throw error;
    }
    const verdict = reconcileQualityBudget(report, readQualityBudget(root), targets, root, 'partial');
    for (const diagnostic of verdict.diagnostics) {
        console.error(diagnostic);
    }
    if (verdict.failed || (result.status !== 0 && !verdict.hadErrors)) {
        throw new Error('preflight quality failed');
    }
}

function recordFailure(failures: string[], stage: string, check: () => void): void {
    try {
        check();
    } catch (error) {
        failures.push(`${stage}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function checkBatch(
    root: string,
    batch: string[],
    batchLabel: string,
    failures: string[],
    budget: { remaining: number }
): void {
    recordFailure(failures, `prettier${batchLabel}`, () => {
        checkFormatting(root, batch, budget);
    });
    recordFailure(failures, `native oxlint${batchLabel}`, () => {
        const nativeTargets = expectedPluginFiles(batch, root, '.oxlintrc.json');
        if (nativeTargets.length > 0) {
            run(root, [
                'exec',
                'oxlint',
                '--config=.oxlint-preflight-native.json',
                '--disable-nested-config',
                '--no-error-on-unmatched-pattern',
                `--threads=${lintThreads()}`,
                '--format=agent',
                ...nativeTargets,
            ]);
        }
    });
    recordFailure(failures, `public oxlint${batchLabel}`, () => {
        const lintTargets = expectedPluginFiles(batch, root);
        if (lintTargets.length > 0) {
            run(root, buildPublicPluginsArgv(lintTargets));
        }
    });
    recordFailure(failures, `quality${batchLabel}`, () => {
        const qualityTargets = expectedPluginFiles(batch, root, '.oxlint-quality.json');
        if (qualityTargets.length > 0) {
            checkQuality(root, qualityTargets);
        }
    });
}

function preflight(root: string, base: string, head: string): void {
    if (!/^[a-f0-9]{40}$/u.test(base) || !/^[a-f0-9]{40}$/u.test(head)) {
        throw new Error('Preflight requires immutable base/head SHAs');
    }
    const targetBatches = batches(changedTargets(root, readCheckoutDiff(root, base, head).diff));
    const failures: string[] = [];
    const budget = { remaining: 3 };
    for (const [index, batch] of targetBatches.entries()) {
        let batchLabel = '';
        if (targetBatches.length > 1) {
            batchLabel = ` (batch ${index + 1} of ${targetBatches.length})`;
        }
        checkBatch(root, batch, batchLabel, failures, budget);
    }
    if (failures.length > 0) {
        throw new Error(['preflight failed:', ...failures].join('\n'));
    }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        preflight(process.cwd(), process.env.BASE_SHA ?? '', process.env.HEAD_SHA ?? '');
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
