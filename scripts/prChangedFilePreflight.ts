#!/usr/bin/env node

import { execFile, spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { FORMAT_DIAGNOSTIC_BYTE_LIMIT, isFormattingTarget, unsafeFormattingTarget } from './formattingSizeAdvisory.ts';
import { parseQualityReport, readQualityBudget, reconcileQualityBudget } from './lintQualityBudget.ts';
import { git, parseChangedRecords, readCheckoutDiff } from './prValidationScopeCheckout.ts';
import { buildPublicPluginsArgv, expectedPluginFiles, lintThreads } from './runLint.ts';
import {
    findRecordedRustSizeCeilingFindings,
    isRustSizeCeilingTriggerPath,
    rustSizeBaselineFindings,
} from './rustSizeCeilings.ts';

// Git pathspecs, Prettier and Oxlint interpret metacharacters in target names.
// Leave those names to the existing full validation rather than broadening a target.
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
        if (record.status === 'D' || !isFormattingTarget(record.path) || unsafeFormattingTarget(record.path)) {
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
        .replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => {
            return `\\u{${character.codePointAt(0)!.toString(16)}}`;
        });
}

type SuggestionBudget = { remaining: number; bytes: number };

type Region = { before: number; removed: number; after: number; added: number };

function formattingRegions(source: string, formatted: string): Region[] {
    const directory = mkdtempSync(resolve(tmpdir(), 'sourdaw-format-'));
    try {
        writeFileSync(resolve(directory, 'before'), source);
        writeFileSync(resolve(directory, 'after'), formatted);
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
        env.GIT_CONFIG_NOSYSTEM = '1';
        env.GIT_CONFIG_GLOBAL = devNull;
        env.GIT_ATTR_NOSYSTEM = '1';
        const result = spawnSync(
            'git',
            [
                'diff',
                '--no-index',
                '--no-ext-diff',
                '--no-textconv',
                '--no-color',
                '--unified=0',
                '--inter-hunk-context=0',
                '--diff-algorithm=myers',
                '--no-indent-heuristic',
                '--',
                'before',
                'after',
            ],
            { cwd: directory, env, encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 }
        );
        if (result.error || result.status !== 1 || result.signal) {
            return [];
        }
        const regions: Region[] = [];
        for (const record of result.stdout.split('\n')) {
            const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(record);
            if (!match) {
                continue;
            }
            regions.push({
                before: Number(match[1]),
                removed: Number(match[2] ?? 1),
                after: Number(match[3]),
                added: Number(match[4] ?? 1),
            });
            if (regions.length === 4) {
                break;
            }
        }
        return regions;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

function reportFormattingRegions(target: string, source: string, formatted: string, budget: SuggestionBudget): void {
    const before = source.split('\n');
    const after = formatted.split('\n');
    let line = 0;
    while (line < Math.max(before.length, after.length) && before[line] === after[line]) {
        line++;
    }
    const regions = formattingRegions(source, formatted);
    if (regions.length === 0) {
        return;
    }
    const lines = [`Prettier suggestion for ${diagnosticText(target)}, line ${line + 1}`];
    for (const region of regions.slice(0, 3)) {
        lines.push(`  @@ -${region.before},${region.removed} +${region.after},${region.added} @@`);
        const oldStart = region.removed === 0 ? region.before : region.before - 1;
        const newStart = region.added === 0 ? region.after : region.after - 1;
        const { removed, added } = region;
        for (const value of before.slice(oldStart, oldStart + Math.min(removed, 4))) {
            lines.push(`  - ${diagnosticText(value)}`);
        }
        for (const value of after.slice(newStart, newStart + Math.min(added, 4))) {
            lines.push(`  + ${diagnosticText(value)}`);
        }
        if (removed > 4 || added > 4) {
            lines.push('  … [additional lines truncated]');
        }
    }
    if (!source.endsWith('\n') && formatted.endsWith('\n')) {
        lines.push('  [terminal newline added]');
    }
    if (regions.length > 3) {
        lines.push('  … [additional regions truncated]');
    }
    for (const output of lines) {
        const bytes = Buffer.byteLength(output) + 1;
        const notice = '  … [suggestion output truncated]';
        const noticeBytes = Buffer.byteLength(notice) + 1;
        if (bytes + noticeBytes > budget.bytes) {
            if (budget.bytes >= noticeBytes) {
                console.error(notice);
            }
            budget.bytes = 0;
            return;
        }
        console.error(output);
        budget.bytes -= bytes;
    }
}

function reportOversizedFormattingSuggestion(target: string, budget: SuggestionBudget): void {
    const message =
        `Prettier suggestion omitted for ${diagnosticText(target)}: ` +
        'file exceeds the 64 KiB diagnostic input limit.';
    const bytes = Buffer.byteLength(message) + 1;
    if (bytes > budget.bytes) {
        return;
    }
    console.error(message);
    budget.bytes -= bytes;
}

async function formattingSuggestion(root: string, target: string, budget: SuggestionBudget): Promise<void> {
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
        } else if (!stat.isFile()) {
            return;
        } else if (stat.size > FORMAT_DIAGNOSTIC_BYTE_LIMIT) {
            reportOversizedFormattingSuggestion(target, budget);
            return;
        }
    }
    const source = readFileSync(path, 'utf8');
    if (Buffer.byteLength(source) > FORMAT_DIAGNOSTIC_BYTE_LIMIT) {
        reportOversizedFormattingSuggestion(target, budget);
        return;
    }
    const require = createRequire(import.meta.url);
    const prettierDirectory = dirname(require.resolve('prettier/package.json', { paths: [root] }));
    const prettier = resolve(prettierDirectory, 'bin/prettier.cjs');
    const formatted = await new Promise<string | null>((_resolve) => {
        let inputFailed = false;
        const child = execFile(
            process.execPath,
            [prettier, '--stdin-filepath', target],
            {
                cwd: root,
                encoding: 'utf8',
                maxBuffer: FORMAT_DIAGNOSTIC_BYTE_LIMIT,
                timeout: 2000,
                killSignal: 'SIGKILL',
            },
            (error, stdout) => {
                if (error || inputFailed) {
                    _resolve(null);
                    return;
                }
                _resolve(stdout);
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
    reportFormattingRegions(target, source, formatted, budget);
}

function shellQuote(value: string): string {
    if (/^[A-Za-z0-9_./@-]+$/u.test(value)) {
        return value;
    }
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function reportFormattingRepairCommand(targets: readonly string[]): void {
    console.error(`Format the listed files with:\npnpm exec prettier --write -- ${targets.map(shellQuote).join(' ')}`);
}

async function checkFormatting(root: string, batch: string[], budget: SuggestionBudget): Promise<void> {
    const args = ['exec', 'prettier', '--check', '--', ...batch];
    const result = await new Promise<{
        status: number | null;
        signal: NodeJS.Signals | null;
        stderr: string;
        saturated: boolean;
    }>((_resolve, reject) => {
        const child = spawn('pnpm', args, { cwd: root, stdio: ['inherit', 'inherit', 'pipe'] });
        const chunks: Buffer[] = [];
        let bytes = 0;
        let saturated = false;
        child.stderr.on('data', (chunk: Buffer) => {
            if (!process.stderr.write(chunk)) {
                child.stderr.pause();
                process.stderr.once('drain', () => child.stderr.resume());
            }
            if (!saturated && bytes + chunk.length <= FORMAT_DIAGNOSTIC_BYTE_LIMIT) {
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
            _resolve({ status, signal, stderr, saturated });
        });
    });
    if (result.status === 1 && !result.signal) {
        const warnings = new Set<string>();
        for (const warning of result.stderr.split(/\r?\n/u)) {
            const boundary = warning.indexOf(' ');
            if (boundary >= 0 && stripVTControlCharacters(warning.slice(0, boundary)) === '[warn]') {
                warnings.add(warning.slice(boundary + 1));
            }
        }
        const unformatted = batch.filter((target) => warnings.has(target));
        if (process.env.GITHUB_ACTIONS === 'true') {
            for (const target of unformatted) {
                if (budget.remaining === 0) {
                    break;
                }
                budget.remaining--;
                try {
                    await formattingSuggestion(root, target, budget);
                } catch {
                    console.error('Prettier suggestion unavailable.');
                }
            }
        }
        if (unformatted.length > 0) {
            reportFormattingRepairCommand(unformatted);
        } else if (result.saturated) {
            reportFormattingRepairCommand(batch);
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
        {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 256 * 1024 * 1024,
        }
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
    budget: SuggestionBudget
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

function hasRustSizeCeilingTrigger(diff: string): boolean {
    return diff !== '' && parseChangedRecords(diff).some(({ path }) => isRustSizeCeilingTriggerPath(path));
}

async function preflight(root: string, base: string, head: string): Promise<void> {
    if (!/^[a-f0-9]{40}$/u.test(base) || !/^[a-f0-9]{40}$/u.test(head)) {
        throw new Error('Preflight requires immutable base/head SHAs');
    }
    const { checkout, diff, firstParent } = readCheckoutDiff(root, base, head);
    const targetBatches = batches(changedTargets(root, diff));
    const failures: string[] = [];
    const budget = { remaining: 3, bytes: 16 * 1024 };
    for (const [index, batch] of targetBatches.entries()) {
        let batchLabel = '';
        if (targetBatches.length > 1) {
            batchLabel = ` (batch ${index + 1} of ${targetBatches.length})`;
        }
        await checkBatch(root, batch, batchLabel, failures, budget);
    }
    if (hasRustSizeCeilingTrigger(diff)) {
        await recordFailure(failures, 'rust size ceilings', () => {
            const comparisonBase =
                checkout === head ? git(root, ['merge-base', firstParent, checkout]).trim() : firstParent;
            if (comparisonBase === '') {
                throw new Error('no merge base between base and head');
            }
            const findings = [
                ...rustSizeBaselineFindings(root, comparisonBase),
                ...findRecordedRustSizeCeilingFindings(root),
            ];
            if (findings.length > 0) {
                console.error(findings.join('\n'));
                throw new Error('rust size ceilings failed');
            }
        });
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
