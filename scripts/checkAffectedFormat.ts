import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { parseChangedRecords, readCheckoutDiff } from './prValidationScopeCheckout.ts';

const fullScope = ['src/**/*.{ts,tsx}', 'scripts/**/*.ts', 'electron/**/*.ts'];
const root = process.cwd();

function affectsFormatter(path: string): boolean {
    const name = basename(path);
    return (
        /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|\.npmrc|\.node-version|\.nvmrc|\.gitattributes|\.gitignore|\.editorconfig|\.prettierignore|\.prettierrc(?:\..*)?|prettier\.config\..+)$/.test(
            name
        ) ||
        path === 'scripts/checkAffectedFormat.ts' ||
        path === 'scripts/prValidationScopeCheckout.ts' ||
        path === '.github/workflows/validation.yml' ||
        path === '.github/actions/setup-pnpm/action.yml'
    );
}

function eligible(path: string): boolean {
    return /^(?:src\/.+\.tsx?|(?:scripts|electron)\/.+\.ts)(?![\s\S])/s.test(path);
}

function record(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('Invalid pull request event');
    }
    return value as Record<string, unknown>;
}

function pullRequestRevisions(): { base: string; head: string } {
    if (process.env.GITHUB_EVENT_NAME !== 'pull_request') {
        throw new Error('Not a pull request');
    }
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) {
        throw new Error('Missing event path');
    }
    const event: unknown = JSON.parse(readFileSync(eventPath, 'utf8'));
    const pullRequest = record(record(event).pull_request);
    const base = record(pullRequest.base).sha;
    const head = record(pullRequest.head).sha;
    if (
        typeof base !== 'string' ||
        typeof head !== 'string' ||
        !/^[a-f0-9]{40}$/.test(base) ||
        !/^[a-f0-9]{40}$/.test(head)
    ) {
        throw new Error('Missing pull request revisions');
    }
    return { base, head };
}

function changedFiles(): string[] {
    const { base, head } = pullRequestRevisions();
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const checkout = git(['rev-parse', 'HEAD']).trim();
    if (checkout !== process.env.GITHUB_SHA || checkout === head) {
        throw new Error('Checkout is not the tested integration merge');
    }
    // The hosted installer probe imports its Python helper before the formatter runs.
    const installerBytecode = /^scripts\/__pycache__\/hostedAptInstall\.cpython-\d+\.pyc$/;
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    if (untracked.some((path) => !installerBytecode.test(path) || !lstatSync(resolve(root, path)).isFile())) {
        throw new Error('Checkout is dirty');
    }
    const records = parseChangedRecords(readCheckoutDiff(root, base, head).diff);
    if (records.some(({ path, status }) => affectsFormatter(path) || /^[UT]/.test(status))) {
        throw new Error('Formatting inputs or file types changed');
    }
    const files: string[] = [];
    for (const { path, status } of records) {
        if (!eligible(path) || status === 'D') {
            continue;
        }
        const target = resolve(root, path);
        try {
            if (!lstatSync(target).isFile()) {
                throw new Error('Changed path is not a regular file');
            }
        } catch (error) {
            if (/^[RC]/.test(status) && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
                continue;
            }
            throw error;
        }
        // Git cannot track files below a symlink, but a dirty checkout must not redirect a path.
        let parent = root;
        for (const part of path.split('/').slice(0, -1)) {
            parent = join(parent, part);
            if (!lstatSync(parent).isDirectory()) {
                throw new Error('Changed path has a non-directory ancestor');
            }
        }
        files.push(target);
    }
    return [...new Set(files)].sort();
}

let targets: string[];
try {
    targets = changedFiles();
} catch (error) {
    console.log(`Checking all formatting: ${error instanceof Error ? error.message : String(error)}`);
    targets = fullScope;
}
if (targets.length === 0) {
    console.log('No affected formatting targets.');
} else {
    // Limit argument size while retaining Prettier's literal-file resolution for special characters.
    for (let offset = 0; offset < targets.length; offset += 100) {
        const result = spawnSync('pnpm', ['exec', 'prettier', '--check', ...targets.slice(offset, offset + 100)], {
            stdio: 'inherit',
        });
        if (result.error) {
            throw result.error;
        }
        if (result.status !== 0) {
            process.exit(result.status ?? 1);
        }
    }
}
