#!/usr/bin/env node

import { execFile, spawn, spawnSync } from 'node:child_process';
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
    let excerpt = text;
    if (text.length > 240) {
        excerpt = `${text.slice(0, 240)}… [truncated]`;
    }
    return JSON.stringify(excerpt)
        .replaceAll('##[', '\\u0023#[')
        .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
            return `\\u{${character.codePointAt(0)!.toString(16)}}`;
        });
}

async function formattingSuggestion(root: string, target: string): Promise<void> {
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
    const formatted = await new Promise<string | null>((resolveOutput) => {
        let inputFailed = false;
        const child = execFile(
            process.execPath,
            [prettier, '--stdin-filepath', target],
            { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024, timeout: 2000, killSignal: 'SIGKILL' },
            (error, stdout) => {
                if (error || inputFailed) {
                    resolveOutput(null);
                    return;
                }
                resolveOutput(stdout);
            }
        );
        child.stdin?.on('error', () => {
            inputFailed = true;
        });
        child.stdin?.end(source);
    });
    if (formatted === null || formatted === source) {
        return;
    }
    const before = source.split('\n');
    const after = formatted.split('\n');
    let line = 0;
    while (line < Math.max(before.length, after.length) && before[line] === after[line]) {
        line++;
    }
    console.error(`Prettier suggestion for ${diagnosticText(target)}, line ${line + 1}`);
    console.error('  Excerpt (up to four lines per side):');
    for (const value of before.slice(line, line + 4)) {
        console.error(`  - ${diagnosticText(value)}`);
    }
    for (const value of after.slice(line, line + 4)) {
        console.error(`  + ${diagnosticText(value)}`);
    }
}

async function checkFormatting(root: string, batch: string[], budget: { remaining: number }): Promise<void> {
    const args = ['exec', 'prettier', '--check', '--', ...batch];
    if (process.env.GITHUB_ACTIONS !== 'true') {
        run(root, args);
        return;
    }
    const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string }>(
        (resolveResult, reject) => {
            const child = spawn('pnpm', args, { cwd: root, stdio: ['inherit', 'inherit', 'pipe'] });
            const chunks: Buffer[] = [];
            let bytes = 0;
            let saturated = false;
            child.stderr.on('data', (chunk: Buffer) => {
                if (!process.stderr.write(chunk)) {
                    child.stderr.pause();
                    process.stderr.once('drain', () => child.stderr.resume());
                }
                if (!saturated && bytes + chunk.length <= 64 * 1024) {
                    chunks.push(chunk);
                    bytes += chunk.length;
                } else {
                    saturated = true;
                }
            });
            child.once('error', reject);
            child.once('close', (status, signal) => {
                let stderr = '';
                if (!saturated) {
                    stderr = Buffer.concat(chunks).toString('utf8');
                }
                resolveResult({ status, signal, stderr });
            });
        }
    );
    if (result.status === 1 && !result.signal) {
        const warnings = new Set<string>();
        for (const warning of result.stderr.split(/\r?\n/u)) {
            const boundary = warning.indexOf(' ');
            if (boundary >= 0 && stripVTControlCharacters(warning.slice(0, boundary)) === '[warn]') {
                warnings.add(warning.slice(boundary + 1));
            }
        }
        for (const target of batch) {
            if (budget.remaining === 0 || !warnings.has(target)) {
                continue;
            }
            budget.remaining--;
            try {
                await formattingSuggestion(root, target);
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

async function recordFailure(failures: string[], stage: string, check: () => void | Promise<void>): Promise<void> {
    try {
        await check();
    } catch (error) {
        failures.push(`${stage}: ${error instanceof Error ? error.message : String(error)}`);
    }
}

async function checkBatch(
    root: string,
    batch: string[],
    batchLabel: string,
    failures: string[],
    budget: { remaining: number }
): Promise<void> {
    await recordFailure(failures, `prettier${batchLabel}`, () => {
        return checkFormatting(root, batch, budget);
    });
    await recordFailure(failures, `native oxlint${batchLabel}`, () => {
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
    await recordFailure(failures, `public oxlint${batchLabel}`, () => {
        const lintTargets = expectedPluginFiles(batch, root);
        if (lintTargets.length > 0) {
            run(root, buildPublicPluginsArgv(lintTargets));
        }
    });
    await recordFailure(failures, `quality${batchLabel}`, () => {
        const qualityTargets = expectedPluginFiles(batch, root, '.oxlint-quality.json');
        if (qualityTargets.length > 0) {
            checkQuality(root, qualityTargets);
        }
    });
}

async function preflight(root: string, base: string, head: string): Promise<void> {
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
        await checkBatch(root, batch, batchLabel, failures, budget);
    }
    if (failures.length > 0) {
        throw new Error(['preflight failed:', ...failures].join('\n'));
    }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        await preflight(process.cwd(), process.env.BASE_SHA ?? '', process.env.HEAD_SHA ?? '');
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    }
}
