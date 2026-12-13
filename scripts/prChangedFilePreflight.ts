#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseChangedRecords, readCheckoutDiff } from './prValidationScopeCheckout.ts';
import { buildPublicPluginsArgv, expectedPluginFiles } from './runLint.ts';

// Git pathspecs, Prettier and Oxlint interpret metacharacters in target names.
// Leave those names to the existing full validation rather than broadening a target.
const SUPPORTED_PATH = /^(?:src\/.+\.tsx?|(?:scripts|electron)\/.+\.ts)$/u;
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

function preflight(root: string, base: string, head: string): void {
    if (!/^[a-f0-9]{40}$/u.test(base) || !/^[a-f0-9]{40}$/u.test(head)) {
        throw new Error('Preflight requires immutable base/head SHAs');
    }
    const targets = changedTargets(root, readCheckoutDiff(root, base, head).diff);
    for (const batch of batches(targets)) {
        run(root, ['exec', 'prettier', '--check', '--', ...batch]);
        const lintTargets = expectedPluginFiles(batch, root);
        if (lintTargets.length > 0) {
            run(root, buildPublicPluginsArgv(lintTargets));
        }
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
