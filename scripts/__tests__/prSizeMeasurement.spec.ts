import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    accessSync,
    chmodSync,
    constants,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { classifySizePath, measure, readSizeTrees } from '../prSizeMeasurement';
import { artifactStorageRootFor } from '../resourceGuardDisk';

const script = resolve('scripts/prSizeMeasurement.ts');
const fixtureGitTimeoutMs = 5_000;
const cliTimeoutMs = 10_000;
const fixtureCleanupHeadroomMs = 5_000;
const cliCaseDeadlineMs = 7 * fixtureGitTimeoutMs + 2 * cliTimeoutMs + fixtureCleanupHeadroomMs;
const attributesCaseDeadlineMs = 6 * fixtureGitTimeoutMs + cliTimeoutMs + fixtureCleanupHeadroomMs;
const fixtureRoots: string[] = [];
const primary = dirname(git(process.cwd(), ['rev-parse', '--path-format=absolute', '--git-common-dir']));
const artifactRoot = artifactStorageRootFor(primary, '');

function git(root: string, args: string[]): string {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/iu.test(name)));
    return execFileSync(
        'git',
        [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'commit.gpgSign=false',
            '-c',
            'user.name=Size Fixture',
            '-c',
            'user.email=size-fixture@example.invalid',
            ...args,
        ],
        {
            cwd: root,
            env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
            encoding: 'utf8',
            timeout: fixtureGitTimeoutMs,
        }
    ).trim();
}

function write(root: string, path: string, contents: string | Buffer): void {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
}

function commit(root: string): string {
    git(root, ['add', '--all']);
    git(root, ['commit', '--allow-empty', '-m', 'fixture']);
    return git(root, ['rev-parse', 'HEAD']);
}

function fixture(): { root: string; base: string } {
    mkdirSync(artifactRoot, { recursive: true });
    const root = mkdtempSync(join(artifactRoot, 'pr-size-spec-'));
    fixtureRoots.push(root);
    git(root, ['init', '--initial-branch=main']);
    write(root, 'README.md', 'baseline\n');
    return { root, base: commit(root) };
}

function corruptGit(root: string, corruption: string, prependPath = true): string {
    const originalPath = process.env.PATH ?? '';
    const realGit = originalPath
        .split(delimiter)
        .map((directory) => resolve(directory, 'git'))
        .find((path) => existsSync(path));
    if (!realGit) {
        throw new Error('Git executable unavailable');
    }
    const bin = join(root, 'git-wrapper');
    mkdirSync(bin);
    const wrapper =
        `#!${process.execPath}\n` +
        `
const { spawnSync } = require('node:child_process');
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const result = spawnSync(${JSON.stringify(realGit)}, args);
if (result.error) throw result.error;
let output = result.stdout;
const kind = ${JSON.stringify(corruption)};
if (kind === 'explicit-git') {
    if (Object.keys(process.env).some((key) => /^(?:GH_|GITHUB_|SOURDAW_GITHUB_APP_|NODE_)/i.test(key))) {
        throw new Error('inherited authorization reached Git');
    }
    appendFileSync(${JSON.stringify(join(root, 'git-calls.jsonl'))}, JSON.stringify(args) + '\\n');
}
if (kind === 'no-lazy-fetch' && process.env.GIT_NO_LAZY_FETCH !== '1') throw new Error('lazy fetching was not disabled');
if (args.includes('--numstat')) {
    if (kind === 'truncate') output = output.subarray(0, -1);
    if (kind === 'omit') output = Buffer.alloc(0);
    if (kind === 'duplicate') output = Buffer.concat([output, output]);
    if (kind === 'mixed') output = Buffer.from('1\\t-\\tsrc/change.ts\\0');
    if (kind === 'unsafe') output = Buffer.from('9007199254740992\\t0\\tsrc/change.ts\\0');
}
if (args.includes('ls-tree') && !args.includes('--name-only')) {
    if (kind === 'tree') output = Buffer.from('bad\\0');
    if (kind === 'tree-omit') output = Buffer.alloc(0);
}
process.stdout.write(output);
process.stderr.write(result.stderr);
process.exitCode = result.status;
`;
    const executable = join(bin, 'git');
    writeFileSync(executable, wrapper, { mode: 0o755 });
    if (prependPath) {
        vi.stubEnv('PATH', `${bin}${delimiter}${originalPath}`);
    }
    return executable;
}

afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of fixtureRoots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('PR size source classification', () => {
    it.each([
        'scripts/check-dependency-boundaries.d.mts',
        'scripts/health-gates-rust.sh',
        'server/start.ts',
        'src/editor.jsx',
        'public/client.cts',
        'vite.config.ts',
        'eslint.config.mjs',
        'index.html',
        'src/synth/docs/filter.ts',
        '.agents/tool.sh',
    ])('counts supported production source %s', (path) => {
        expect(classifySizePath(path)).toBe('production');
    });

    it.each([
        ['docs/tests/example.ts', 'test'],
        ['src/example.md', 'docs'],
        ['.agents/fixtures/example.ts', 'test'],
        ['.agents/tool.test.sh', 'test'],
        ['.agents/example.md', 'docs'],
        ['docs/assets/image.png', 'docs'],
        ['crates/engine/tests/audio.rs', 'test'],
        ['scripts/__tests__/size.spec.ts', 'test'],
        ['tests/e2e/workflow.ts', 'test'],
        ['src/example.test.mts', 'test'],
        ['public/image.png', 'other'],
        ['package.json', 'other'],
    ])('classifies %s as %s', (path, expected) => {
        expect(classifySizePath(path)).toBe(expected);
    });
});

describe('immutable PR size evidence', () => {
    it('counts cumulative authored changes from the unique merge base after base divergence', () => {
        const { root, base } = fixture();
        write(root, 'src/author.ts', 'one\ntwo\n');
        commit(root);
        write(root, 'src/author.ts', 'one\ntwo\nthree\n');
        const head = commit(root);
        git(root, ['checkout', '-b', 'base-side', base]);
        write(root, 'src/base-only.ts', 'outside authored diff\n');
        const trustedBase = commit(root);
        const result = measure(trustedBase, head, root);

        expect(result).toMatchObject({
            base: trustedBase,
            head,
            mergeBase: base,
            productionLines: { known: 3, complete: true },
        });
        expect(result.rows.map((row) => row.path)).toEqual(['src/author.ts']);
    });

    it('exposes frozen endpoint identities and source facts independently of the working tree', () => {
        const { root, base } = fixture();
        write(root, 'server/start.mts', 'start\n');
        write(root, 'tests/e2e/play.ts', 'test\n');
        write(root, 'public/image.png', Buffer.from([0, 1]));
        const head = commit(root);
        write(root, 'server/start.mts', 'uncommitted\n');
        const trees = readSizeTrees(base, head, root);

        expect(trees.base).toMatchObject({ commit: base, tree: git(root, ['rev-parse', `${base}^{tree}`]) });
        expect(trees.candidate).toMatchObject({ commit: head, tree: git(root, ['rev-parse', `${head}^{tree}`]) });
        expect(trees.candidate.entries).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: 'server/start.mts',
                    category: 'production',
                    source: true,
                    mode: '100644',
                }),
                expect.objectContaining({ path: 'tests/e2e/play.ts', category: 'test', source: true }),
                expect.objectContaining({ path: 'public/image.png', category: 'other', source: false }),
            ])
        );
        expect(Object.isFrozen(trees)).toBe(true);
        expect(Object.isFrozen(trees.candidate.entries)).toBe(true);
        expect(trees.candidate.entries.every(Object.isFrozen)).toBe(true);
    });

    it('reads a real linked worktree with the repository worktree configuration extension', () => {
        const { root, base } = fixture();
        write(root, 'server/start.ts', 'start\n');
        const head = commit(root);
        git(root, ['config', 'extensions.worktreeConfig', 'true']);
        const linked = join(root, 'linked');
        git(root, ['worktree', 'add', '--detach', linked, head]);

        expect(measure(base, head, linked).productionLines).toEqual({ known: 1, complete: true });
        git(linked, ['config', '--worktree', 'diff.hidden.binary', 'true']);
        expect(() => measure(base, head, linked)).toThrow('unsupported Git evidence configuration');
    });

    it('accepts raw tree IDs for the shared tree reader while keeping measurement commit-only', () => {
        const { root, base } = fixture();
        write(root, 'server/start.ts', 'start\n');
        const head = commit(root);
        const baseTree = git(root, ['rev-parse', `${base}^{tree}`]);
        const headTree = git(root, ['rev-parse', `${head}^{tree}`]);
        const trees = readSizeTrees(baseTree, headTree, root);

        expect(trees.base.tree).toBe(baseTree);
        expect(trees.candidate.tree).toBe(headTree);
        expect(trees.candidate.entries.find((entry) => entry.path === 'server/start.ts')?.source).toBe(true);
        expect(() => measure(baseTree, headTree, root)).toThrow();
    });

    it('bounds the measurement payload to endpoint IDs and changed records', () => {
        const { root, base } = fixture();
        const result = measure(base, base, root);
        expect(result.trees).toEqual({
            base: git(root, ['rev-parse', `${base}^{tree}`]),
            candidate: git(root, ['rev-parse', `${base}^{tree}`]),
        });
        expect(result.rows).toEqual([]);
    });

    it('refuses shallow ancestry before advising on the authored diff', () => {
        const { root } = fixture();
        write(root, 'server/start.ts', 'start\n');
        const head = commit(root);
        const shallow = join(root, 'shallow');
        git(root, ['clone', '--depth=1', `file://${root}`, shallow]);
        expect(() => measure(head, head, shallow)).toThrow('shallow');
    });

    it('preserves tabs and newlines in paths and separates test and other totals', () => {
        const { root, base } = fixture();
        write(root, 'src/tab\tline\n.ts', 'production\n');
        write(root, 'tests/e2e/play.ts', 'test\n'.repeat(4));
        write(root, 'config.json', '{}\n');
        const result = measure(base, commit(root), root);

        expect(result.rows.map((row) => row.path)).toContain('src/tab\tline\n.ts');
        expect(result.categories.production).toMatchObject({ files: 1, added: 1 });
        expect(result.categories.test).toMatchObject({ files: 1, added: 4 });
        expect(result.categories.other).toMatchObject({ files: 1, added: 1 });
    });

    it('includes recognized root code in snapshot source facts and production measurement', () => {
        const { root, base } = fixture();
        write(root, 'vite.config.ts', 'typescript\n');
        write(root, 'eslint.config.mjs', 'javascript\n');
        write(root, 'index.html', 'html\n');
        write(root, 'package.json', '{}\n');
        const head = commit(root);
        const trees = readSizeTrees(base, head, root);
        const source = trees.candidate.entries.filter((entry) => entry.source).map((entry) => entry.path);

        expect(source).toEqual(['eslint.config.mjs', 'index.html', 'vite.config.ts']);
        expect(measure(base, head, root).categories.production).toMatchObject({ files: 3, added: 3 });
        expect(trees.candidate.entries.find((entry) => entry.path === 'package.json')).toMatchObject({
            category: 'other',
            source: false,
        });
    });

    it('counts supported source inside documentation paths while retaining docs and asset categories', () => {
        const { root, base } = fixture();
        write(root, 'src/synth/docs/filter.ts', 'filter\n');
        write(root, '.agents/tool.sh', 'tool\n');
        write(root, '.agents/tool.test.sh', 'test\n');
        write(root, '.agents/example.md', 'example\n');
        write(root, 'docs/assets/image.png', 'asset\n');
        write(root, 'package.json', '{}\n');
        const head = commit(root);
        const trees = readSizeTrees(base, head, root);

        expect(trees.candidate.entries.filter((entry) => entry.source).map((entry) => entry.path)).toEqual([
            '.agents/tool.sh',
            '.agents/tool.test.sh',
            'src/synth/docs/filter.ts',
        ]);
        expect(trees.candidate.entries.find((entry) => entry.path === '.agents/tool.test.sh')).toMatchObject({
            category: 'test',
            source: true,
        });
        expect(trees.candidate.entries.find((entry) => entry.path === '.agents/example.md')).toMatchObject({
            category: 'docs',
            source: false,
        });
        const result = measure(base, head, root);
        expect(result.categories.production).toMatchObject({ files: 2, added: 2 });
        expect(result.categories.test).toMatchObject({ files: 1, added: 1 });
        expect(result.categories.other).toMatchObject({ files: 1, added: 1 });
    });

    it.each([
        ['src/synth/docs/filter.ts', 'docs', 0],
        ['.agents/tool.test.sh', 'docs', 0],
        ['src/filter.ts', 'production', 1],
        ['tests/filter.test.ts', 'test', 0],
    ] as const)(
        'preserves nonregular category accounting for %s',
        (path, category, productionFiles) => {
            const { root, base } = fixture();
            const absolute = join(root, path);
            mkdirSync(dirname(absolute), { recursive: true });
            symlinkSync('target', absolute);
            const head = commit(root);
            const trees = readSizeTrees(base, head, root);
            const result = measure(base, head, root);

            expect(trees.candidate.entries.find((entry) => entry.path === path)).toMatchObject({
                mode: '120000',
                category,
                source: false,
            });
            expect(result.rows).toEqual([expect.objectContaining({ path, category })]);
            expect(result.raw.files).toBe(1);
            expect(result.categories.production.files).toBe(productionFiles);
        },
        7 * fixtureGitTimeoutMs + fixtureCleanupHeadroomMs
    );

    it(
        'keeps removed production lines visible when a regular documentation-path source becomes a symlink',
        () => {
            const { root } = fixture();
            const path = 'src/synth/docs/filter.ts';
            write(root, path, 'first\nsecond\n');
            const base = commit(root);
            rmSync(join(root, path));
            symlinkSync('target', join(root, path));
            const result = measure(base, commit(root), root);

            expect(result.rows).toEqual([
                expect.objectContaining({
                    path,
                    category: 'production',
                    deleted: 2,
                    old: expect.objectContaining({ mode: '100644', source: true }),
                    next: expect.objectContaining({ mode: '120000', source: false }),
                }),
            ]);
            expect(result.categories.production).toMatchObject({ files: 1, deleted: 2 });
        },
        10 * fixtureGitTimeoutMs + fixtureCleanupHeadroomMs
    );

    it.each([
        {
            kind: 'exact',
            moves: ['src/new.ts', 'src/old.ts'],
            raw: { files: 2, added: 2, deleted: 2 },
            effective: { files: 0, added: 0, deleted: 0 },
        },
        {
            kind: 'copy',
            moves: [],
            raw: { files: 1, added: 2, deleted: 0 },
            effective: { files: 1, added: 2, deleted: 0 },
        },
        {
            kind: 'duplicate',
            moves: [],
            raw: { files: 2, added: 2, deleted: 2 },
            effective: { files: 2, added: 2, deleted: 2 },
        },
        {
            kind: 'edited',
            moves: [],
            raw: { files: 2, added: 2, deleted: 2 },
            effective: { files: 2, added: 2, deleted: 2 },
        },
        {
            kind: 'mode',
            moves: [],
            raw: { files: 2, added: 2, deleted: 2 },
            effective: { files: 2, added: 2, deleted: 2 },
        },
        {
            kind: 'category',
            moves: [],
            raw: { files: 2, added: 2, deleted: 2 },
            effective: { files: 2, added: 2, deleted: 2 },
        },
    ])('qualifies the $kind move case', ({ kind, moves, raw, effective }) => {
        const { root } = fixture();
        write(root, 'src/old.ts', 'unique\ncontent\n');
        if (kind === 'duplicate') {
            write(root, 'src/duplicate.ts', 'unique\ncontent\n');
        }
        const base = commit(root);
        const destination = kind === 'category' ? 'tests/new.ts' : 'src/new.ts';
        write(root, destination, kind === 'edited' ? 'changed\ncontent\n' : 'unique\ncontent\n');
        if (kind !== 'copy') {
            rmSync(join(root, 'src/old.ts'));
        }
        if (kind === 'mode') {
            chmodSync(join(root, destination), 0o755);
        }
        const result = measure(base, commit(root), root);

        expect(result.evidence.moves.sort()).toEqual(moves);
        expect(result.raw).toMatchObject(raw);
        expect(result.effective).toMatchObject(effective);
    });

    it('preserves a leading U+FEFF in the only candidate path', () => {
        const { root, base } = fixture();
        const path = '\uFEFFfirst.ts';
        rmSync(join(root, 'README.md'));
        write(root, path, 'source\n');
        const head = commit(root);
        const trees = readSizeTrees(base, head, root);
        const result = measure(base, head, root);

        expect(trees.candidate.entries.map((entry) => entry.path)).toEqual([path]);
        expect(result.rows.map((row) => row.path)).toEqual(['README.md', path]);
        expect(result.categories.production).toMatchObject({ files: 1, added: 1 });
    });

    it('uses trusted base attributes despite candidate and working-tree binary claims', () => {
        const { root, base } = fixture();
        write(root, 'src/change.ts', 'one\ntwo\n');
        write(root, '.gitattributes', 'src/*.ts -diff\n');
        const head = commit(root);
        write(root, '.gitattributes', '* -diff\n');

        expect(measure(base, head, root).productionLines).toEqual({ known: 2, complete: true });
    });

    it('ignores inherited Git object and configuration overlays', () => {
        const { root, base } = fixture();
        write(root, 'src/change.ts', 'one\ntwo\n');
        const head = commit(root);
        git(root, ['replace', head, base]);
        vi.stubEnv('GIT_OBJECT_DIRECTORY', join(root, 'absent-objects'));
        vi.stubEnv('GIT_CONFIG_COUNT', '1');
        vi.stubEnv('GIT_CONFIG_KEY_0', 'diff.noprefix');
        vi.stubEnv('GIT_CONFIG_VALUE_0', 'true');

        expect(measure(base, head, root).productionLines).toEqual({ known: 2, complete: true });
    });

    it('uses the supplied Git executable for tree and numstat reads without inherited authorization', () => {
        const { root, base } = fixture();
        write(root, 'src/change.ts', 'changed\n');
        const head = commit(root);
        const executable = corruptGit(root, 'explicit-git', false);
        vi.stubEnv('PATH', join(root, 'no-path-git'));
        vi.stubEnv('GH_TOKEN', 'fixture-token');
        vi.stubEnv('GITHUB_TOKEN', 'fixture-token');
        vi.stubEnv('SOURDAW_GITHUB_APP_PRIVATE_KEY', 'fixture-key');

        expect(measure(base, head, root, executable).productionLines).toEqual({ known: 1, complete: true });
        expect(readSizeTrees(base, head, root, executable).candidate.commit).toBe(head);
        const calls = readFileSync(join(root, 'git-calls.jsonl'), 'utf8');
        expect(calls).toContain('"ls-tree"');
        expect(calls).toContain('"--numstat"');
    });

    it('disables implicit lazy fetching for every measurement Git child', () => {
        const { root, base } = fixture();
        corruptGit(root, 'no-lazy-fetch');
        expect(measure(base, base, root).productionLines).toEqual({ known: 0, complete: true });
    });

    it(
        'accepts a regular empty native attributes file in common and linked Git directories',
        () => {
            const { root, base } = fixture();
            write(root, '.git/info/attributes', '');
            const linked = join(root, 'linked');
            git(root, ['worktree', 'add', '--detach', linked, base]);
            const linkedGit = git(linked, ['rev-parse', '--absolute-git-dir']);
            write(linkedGit, 'info/attributes', '');

            expect(measure(base, base, linked).productionLines).toEqual({ known: 0, complete: true });
            const result = spawnSync(process.execPath, [script, base, base], {
                cwd: linked,
                encoding: 'utf8',
                timeout: cliTimeoutMs,
            });
            expect(result.error).toBeUndefined();
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({ base, head: base });
        },
        attributesCaseDeadlineMs
    );

    it('refuses nonempty native attributes that can hide source diffs', () => {
        const { root, base } = fixture();
        write(root, '.git/info/attributes', '*.ts -diff\n');
        expect(() => measure(base, base, root)).toThrow('unsupported native info/attributes');
    });

    it.each(['symlink', 'directory', 'broken-symlink'])('refuses a %s native attributes overlay', (kind) => {
        const { root, base } = fixture();
        const attributes = join(root, '.git/info/attributes');
        if (kind === 'directory') {
            mkdirSync(attributes);
        } else {
            const target = join(root, 'empty-attributes');
            if (kind === 'symlink') {
                writeFileSync(target, '');
            }
            symlinkSync(target, attributes);
        }
        expect(() => measure(base, base, root)).toThrow('unsupported native info/attributes');
    });

    it('refuses empty native graft evidence', () => {
        const { root, base } = fixture();
        write(root, '.git/info/grafts', '');
        expect(() => measure(base, base, root)).toThrow('unsupported native info/grafts');
    });

    it('fails closed when native attribute metadata cannot be read', () => {
        const { root, base } = fixture();
        const info = join(root, '.git/info');
        write(root, '.git/info/attributes', '');
        chmodSync(info, 0o000);
        try {
            expect(() => measure(base, base, root)).toThrow();
        } finally {
            chmodSync(info, 0o755);
        }
    });

    it('refuses an empty native attributes file without read access', () => {
        const { root, base } = fixture();
        const attributes = join(root, '.git/info/attributes');
        write(root, '.git/info/attributes', '');
        chmodSync(attributes, 0o000);
        try {
            expect(() => accessSync(attributes, constants.R_OK)).toThrow(/EACCES/u);
            expect(() => measure(base, base, root)).toThrow(/EACCES/u);
        } finally {
            chmodSync(attributes, 0o644);
        }
    });

    it('refuses configured binary diff drivers', () => {
        const { root, base } = fixture();
        git(root, ['config', 'diff.hidden.binary', 'true']);
        expect(() => measure(base, base, root)).toThrow('unsupported Git evidence configuration');
    });

    it.each(['truncate', 'omit', 'duplicate', 'mixed', 'unsafe', 'tree', 'tree-omit'])(
        'rejects %s Git capture evidence despite successful child exit',
        (kind) => {
            const { root, base } = fixture();
            write(root, 'src/change.ts', 'changed\n');
            const head = commit(root);
            corruptGit(root, kind);

            expect(() => measure(base, head, root)).toThrow(/NUL|numstat|line count|tree/u);
        }
    );

    it('rejects non-UTF8 paths rather than merging lossy path identities', () => {
        const { root, base } = fixture();
        mkdirSync(join(root, 'src'));
        writeFileSync(
            Buffer.concat([Buffer.from(`${root}/src/`), Buffer.from([255]), Buffer.from('.ts')]),
            'changed\n'
        );
        const head = commit(root);
        expect(() => measure(base, head, root)).toThrow(/encoded data/u);
    });

    it('rejects abbreviated, symbolic and missing commit evidence', () => {
        const { root, base } = fixture();
        expect(() => measure(base.slice(0, 12), base, root)).toThrow('full lowercase commit ID');
        expect(() => measure('HEAD', base, root)).toThrow('full lowercase commit ID');
        expect(() => measure('f'.repeat(40), base, root)).toThrow();
    });

    it('rejects multiple merge bases', () => {
        const { root, base } = fixture();
        const tree = git(root, ['rev-parse', `${base}^{tree}`]);
        const a = git(root, ['commit-tree', tree, '-p', base, '-m', 'a']);
        const b = git(root, ['commit-tree', tree, '-p', base, '-m', 'b']);
        const first = git(root, ['commit-tree', tree, '-p', a, '-p', b, '-m', 'first']);
        const second = git(root, ['commit-tree', tree, '-p', b, '-p', a, '-m', 'second']);
        expect(() => measure(first, second, root)).toThrow('exactly one merge base');
    });
});

describe('generated baseline proof', () => {
    const output = 'src/modules/AudioEngine/wasm/daw_dsp.js';
    const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
    const manifest = (text: string) =>
        JSON.stringify({ packages: { 'daw-dsp': { artifacts: { [output]: digest(text) } } } });

    it('annotates only identical canonical path, mode and bytes and retains unproven additions', () => {
        const { root } = fixture();
        const old = 'generated\n'.repeat(3);
        write(root, output, old);
        write(root, 'public/wasm/manifest.json', manifest(old));
        const base = commit(root);
        expect(
            readSizeTrees(base, base, root).candidate.entries.find((entry) => entry.path === output)?.generated
        ).toEqual({ sha256: digest(old) });
        write(root, output, 'changed\n'.repeat(5));
        write(root, 'public/wasm/manifest.json', manifest('changed\n'.repeat(5)));
        const head = commit(root);
        const result = measure(base, head, root);

        expect(
            readSizeTrees(base, head, root).candidate.entries.find((entry) => entry.path === output)?.generated
        ).toBeUndefined();
        expect(result.categories.production).toMatchObject({ added: 5, deleted: 0, files: 1 });
        expect(result.evidence.generatedBaseline).toEqual([{ path: output, deleted: 3, sha256: digest(old) }]);
    });

    it('does not accept head-authored manifest claims as exemptions', () => {
        const { root, base } = fixture();
        write(root, output, 'claimed\n'.repeat(4));
        write(root, 'public/wasm/manifest.json', manifest('claimed\n'.repeat(4)));
        const head = commit(root);
        const result = measure(base, head, root);

        expect(result.categories.production.added).toBe(4);
        expect(result.evidence.generatedBaseline).toEqual([]);
        expect(
            readSizeTrees(base, head, root).candidate.entries.find((entry) => entry.path === output)?.generated
        ).toBeUndefined();
    });

    it('removes deleted verified generated outputs from effective file counts', () => {
        const { root } = fixture();
        write(root, output, 'generated\n');
        write(root, 'public/wasm/manifest.json', manifest('generated\n'));
        const base = commit(root);
        rmSync(join(root, output));
        const result = measure(base, commit(root), root);

        expect(result.rawCategories.production).toMatchObject({ files: 1, deleted: 1 });
        expect(result.categories.production).toMatchObject({ files: 0, deleted: 0 });
        expect(result.evidence.generatedBaseline).toEqual([
            { path: output, deleted: 1, sha256: digest('generated\n') },
        ]);
    });

    it('rejects escaped duplicate keys in nested baseline manifest objects', () => {
        const { root } = fixture();
        write(root, 'public/wasm/manifest.json', '{"packages":{"daw-dsp":{"artifacts":{},"artif\\u0061cts":{}}}}');
        const base = commit(root);

        expect(() => measure(base, base, root)).toThrow('baseline wasm manifest: invalid JSON: duplicate key artifacts');
    });

    it.each(['digest', 'duplicate', 'missing', 'shape', 'json'])('rejects malformed %s baseline proof', (kind) => {
        const { root } = fixture();
        write(root, output, 'actual\n');
        let proof = manifest(kind === 'digest' ? 'different\n' : 'actual\n');
        if (kind === 'duplicate') {
            proof = `{"packages":{},"packages":${JSON.stringify({ 'daw-dsp': { artifacts: { [output]: digest('actual\n') } } })}}`;
        }
        if (kind === 'missing') {
            rmSync(join(root, output));
        }
        if (kind === 'shape') {
            proof = '{"packages":[]}';
        }
        if (kind === 'json') {
            proof = '{';
        }
        write(root, 'public/wasm/manifest.json', proof);
        const base = commit(root);
        expect(() => measure(base, base, root)).toThrow(/baseline wasm|duplicate key/u);
    });
});

describe('advisory boundaries and incomplete evidence', () => {
    it.each([600, 601, 1000, 1001, 1600, 1601])('reports the exact %i-line boundary without enforcing it', (lines) => {
        const { root, base } = fixture();
        write(root, 'src/change.ts', 'line\n'.repeat(lines));
        const result = measure(base, commit(root), root);
        expect(result.advisory).toEqual({ overTarget: lines > 600, warn: lines > 1000, strongWarning: lines > 1600 });
    });

    it.each([29, 30, 49, 50])('reports the exact %i-file boundary', (files) => {
        const { root, base } = fixture();
        for (let index = 0; index < files; index += 1) {
            write(root, `src/file-${index}.ts`, `line ${index}\n`);
        }
        const result = measure(base, commit(root), root);
        expect(result.advisory).toEqual({ overTarget: false, warn: files >= 30, strongWarning: files >= 50 });
    });

    it('retains binary file counts and reports unknown negative line advice', () => {
        const { root, base } = fixture();
        write(root, 'src/binary.ts', Buffer.from([0, 1, 2]));
        const result = measure(base, commit(root), root);

        expect(result.categories.production).toMatchObject({ files: 1, binary: 1, added: 0, deleted: 0 });
        expect(result.productionLines).toEqual({ known: 0, complete: false });
        expect(result.advisory).toEqual({ overTarget: null, warn: null, strongWarning: null });
    });

    it('can establish known line and file threshold hits despite binary evidence', () => {
        const { root, base } = fixture();
        for (let index = 0; index < 50; index += 1) {
            write(root, `src/binary-${index}.ts`, Buffer.from([0, index]));
        }
        write(root, 'src/known.ts', 'line\n'.repeat(601));
        const result = measure(base, commit(root), root);

        expect(result.productionLines).toEqual({ known: 601, complete: false });
        expect(result.advisory).toEqual({ overTarget: true, warn: true, strongWarning: true });
    });

    it(
        'runs the native CLI successfully for threshold advice and rejects malformed arguments',
        () => {
            const { root, base } = fixture();
            write(root, 'src/change.ts', 'line\n'.repeat(1601));
            const head = commit(root);
            const success = spawnSync(process.execPath, [script, base, head], {
                cwd: root,
                encoding: 'utf8',
                timeout: cliTimeoutMs,
            });
            expect(success.error).toBeUndefined();
            expect(success.status).toBe(0);
            expect(JSON.parse(success.stdout)).toMatchObject({ head, advisory: { strongWarning: true } });

            const failure = spawnSync(process.execPath, [script, 'HEAD', head], {
                cwd: root,
                encoding: 'utf8',
                timeout: cliTimeoutMs,
            });
            expect(failure.error).toBeUndefined();
            expect(failure.status).toBe(1);
            expect(failure.stderr).toContain('full lowercase commit ID');
        },
        cliCaseDeadlineMs
    );
});
