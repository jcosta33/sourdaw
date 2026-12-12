import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const script = resolve('scripts/checkAffectedFormat.ts');
const installerBytecode = 'scripts/__pycache__/hostedAptInstall.cpython-312.pyc';
const roots: string[] = [];

function fixture(realFormatter = false) {
    const root = mkdtempSync(join(tmpdir(), 'affected-format-'));
    roots.push(root);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    const write = (path: string, content: string) => {
        const target = join(root, path);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
    };
    git('init', '-q', '-b', 'base');
    write('.git/info/exclude', 'bin/\nevent.json\narguments.json\n');
    git('config', 'core.excludesFile', join(root, '.git', 'empty-excludes'));
    write('.git/empty-excludes', '');
    git('config', 'user.email', 'fixture@example.invalid');
    git('config', 'user.name', 'Fixture');
    write('src/existing.ts', 'const existing = 1;\n');
    write('README.md', 'before\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feature');
    const run = (
        files: Record<string, string>,
        options: {
            event?: string;
            prepare?: (root: string) => void;
            advanceBase?: boolean;
            checkoutFiles?: Record<string, string>;
        } = {}
    ) => {
        const { event = 'pull_request', prepare, advanceBase = false, checkoutFiles = {} } = options;
        for (const [path, content] of Object.entries(files)) {
            write(path, content);
        }
        prepare?.(root);
        git('add', '.');
        git('commit', '-qm', 'feature');
        const head = git('rev-parse', 'HEAD');
        git('checkout', '-q', 'base');
        if (advanceBase) {
            write('src/base-only.ts', 'const x = 1;\n');
            git('add', '.');
            git('commit', '-qm', 'advance base');
        }
        git('merge', '--no-ff', '-qm', 'integration', head);
        for (const [path, content] of Object.entries(checkoutFiles)) {
            write(path, content);
        }
        const bin = join(root, 'bin');
        mkdirSync(bin);
        const output = join(root, 'arguments.json');
        write(
            'bin/pnpm',
            `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));\n${
                realFormatter
                    ? `const child = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(resolve('node_modules/prettier/bin/prettier.cjs'))}, ...process.argv.slice(4)], { stdio: 'inherit' }); process.exit(child.status ?? 1);\n`
                    : ''
            }`
        );
        chmodSync(join(bin, 'pnpm'), 0o755);
        const eventPath = join(root, 'event.json');
        write('event.json', JSON.stringify({ pull_request: { base: { sha: base }, head: { sha: head } } }));
        const result = spawnSync(process.execPath, [script], {
            cwd: root,
            encoding: 'utf8',
            env: {
                ...process.env,
                PATH: `${bin}:${process.env.PATH ?? ''}`,
                GITHUB_EVENT_NAME: event,
                GITHUB_EVENT_PATH: eventPath,
                GITHUB_SHA: git('rev-parse', 'HEAD'),
            },
        });
        const args = (): unknown => JSON.parse(readFileSync(output, 'utf8'));
        return { result, args, root };
    };
    return { run };
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('affected formatting', () => {
    it('checks only eligible changed files with literal paths', () => {
        const { result, args, root } = fixture().run({
            'src/[odd] name.tsx': 'bad\n',
            'scripts/probe.ts': 'bad\n',
            'scripts/ignored.tsx': 'bad\n',
            'README.md': 'after\n',
        });
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual([
            'exec',
            'prettier',
            '--check',
            join(root, 'scripts/probe.ts'),
            join(root, 'src/[odd] name.tsx'),
        ]);
        const actual = spawnSync(
            process.execPath,
            [resolve('node_modules/prettier/bin/prettier.cjs'), '--check', join(root, 'src/[odd] name.tsx')],
            { cwd: root, encoding: 'utf8' }
        );
        expect(actual.status, actual.stderr).toBe(1);
        expect(actual.stderr).toContain('[odd] name.tsx');
    });
    it('checks changed files whose names contain line breaks as the original glob does', () => {
        const name = 'src/line\nbreak.ts';
        const { result, args, root } = fixture().run({ [name]: 'const value=1\n' });
        const actual = spawnSync(
            process.execPath,
            [resolve('node_modules/prettier/bin/prettier.cjs'), '--list-different', 'src/**/*.{ts,tsx}'],
            { cwd: root, encoding: 'utf8' }
        );
        expect(actual.status, actual.stderr).toBe(1);
        expect(actual.stdout).toContain(name);
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual(['exec', 'prettier', '--check', join(root, name)]);
    });
    it('propagates Prettier failure for an affected file and succeeds for a formatted file', () => {
        const broken = fixture(true).run({ 'src/broken.ts': 'const value=1\n' });
        expect(broken.result.status, broken.result.stderr).toBe(1);
        expect(broken.result.stderr).toContain('broken.ts');
        expect(broken.args()).toEqual(['exec', 'prettier', '--check', join(broken.root, 'src/broken.ts')]);

        const clean = fixture(true).run({ 'src/clean.ts': 'const value = 1;\n' });
        expect(clean.result.status, clean.result.stderr).toBe(0);
        expect(clean.args()).toEqual(['exec', 'prettier', '--check', join(clean.root, 'src/clean.ts')]);
    });
    it('does not invoke Prettier for documentation-only changes', () => {
        const { result, args } = fixture().run({ 'README.md': 'after\n' });
        expect(result.status, result.stderr).toBe(0);
        expect(args).toThrow();
    });
    it.each(['.prettierignore', 'src/.prettierrc', 'package.json', 'pnpm-lock.yaml'])(
        'checks the full tree when %s changes',
        (path) => {
            const { result, args } = fixture().run({ [path]: path === 'package.json' ? '{}\n' : 'changed\n' });
            expect(result.status, result.stderr).toBe(0);
            expect(args()).toEqual([
                'exec',
                'prettier',
                '--check',
                'src/**/*.{ts,tsx}',
                'scripts/**/*.ts',
                'electron/**/*.ts',
            ]);
        }
    );
    it('keeps changed-file scope with installer bytecode', () => {
        const { result, args, root } = fixture().run(
            { 'src/feature.ts': 'bad\n' },
            { checkoutFiles: { [installerBytecode]: 'generated bytecode' } }
        );
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual(['exec', 'prettier', '--check', join(root, 'src/feature.ts')]);
    });

    it.each(['src/.prettierrc', 'src/untracked.ts', 'scripts/__pycache__/other.cpython-312.pyc'])(
        'checks the full tree with installer bytecode and untracked %s',
        (path) => {
            const { result, args } = fixture().run(
                { 'src/feature.ts': 'bad\n' },
                { checkoutFiles: { [installerBytecode]: 'generated bytecode', [path]: 'untracked' } }
            );
            expect(result.status, result.stderr).toBe(0);
            expect(result.stdout).toContain('Checkout is dirty');
            expect(args()).toEqual([
                'exec',
                'prettier',
                '--check',
                'src/**/*.{ts,tsx}',
                'scripts/**/*.ts',
                'electron/**/*.ts',
            ]);
        }
    );
    it('checks the full tree with installer bytecode and tracked drift outside the formatter globs', () => {
        const { result, args } = fixture().run(
            { 'src/feature.ts': 'bad\n' },
            { checkoutFiles: { [installerBytecode]: 'generated bytecode', 'README.md': 'tracked drift\n' } }
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('Selection checkout has dirty tracked inputs');
        expect(args()).toEqual([
            'exec',
            'prettier',
            '--check',
            'src/**/*.{ts,tsx}',
            'scripts/**/*.ts',
            'electron/**/*.ts',
        ]);
    });

    it('ignores changes already present in the actual first parent', () => {
        const { result, args, root } = fixture().run({ 'src/feature.ts': 'bad\n' }, { advanceBase: true });
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual(['exec', 'prettier', '--check', join(root, 'src/feature.ts')]);
    });
    it('selects the destination of a rename and skips the deleted source', () => {
        const { result, args, root } = fixture().run(
            {},
            { prepare: (root) => renameSync(join(root, 'src/existing.ts'), join(root, 'src/renamed.ts')) }
        );
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual(['exec', 'prettier', '--check', join(root, 'src/renamed.ts')]);
    });
    it('falls back to the full tree for an affected symlink', () => {
        const { result, args } = fixture().run(
            {},
            { prepare: (root) => symlinkSync('existing.ts', join(root, 'src/link.ts')) }
        );
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual([
            'exec',
            'prettier',
            '--check',
            'src/**/*.{ts,tsx}',
            'scripts/**/*.ts',
            'electron/**/*.ts',
        ]);
    });
    it('checks the full tree for non-PR invocations', () => {
        const { result, args } = fixture().run({ 'README.md': 'after\n' }, { event: 'schedule' });
        expect(result.status, result.stderr).toBe(0);
        expect(args()).toEqual([
            'exec',
            'prettier',
            '--check',
            'src/**/*.{ts,tsx}',
            'scripts/**/*.ts',
            'electron/**/*.ts',
        ]);
    });
});
