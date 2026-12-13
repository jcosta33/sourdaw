import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, expect, it } from 'vitest';

const repository = resolve(import.meta.dirname, '../..');
const entry = join(repository, 'scripts/prChangedFilePreflight.ts');
const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'preflight-'));
    roots.push(root);
    for (const file of ['.oxlint-plugins.json', '.prettierignore', '.prettierrc']) {
        cpSync(join(repository, file), join(root, file));
    }
    mkdirSync(join(root, 'scripts/lint'), { recursive: true });
    cpSync(join(repository, 'scripts/lint/sourdaw.mjs'), join(root, 'scripts/lint/sourdaw.mjs'));
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'));
    writeFileSync(join(root, '.gitignore'), 'node_modules\n');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.invalid');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src/deleted.ts'), 'bad formatting\n');
    writeFileSync(join(root, 'src/original.ts'), 'export const uniqueRenamedValue=12345\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    const write = (path: string, contents: string) => {
        mkdirSync(join(root, path, '..'), { recursive: true });
        writeFileSync(join(root, path), contents);
    };
    const run = () => {
        git('add', '-A');
        git('commit', '-qm', 'change');
        return spawnSync('node', [entry], {
            cwd: root,
            env: { ...process.env, BASE_SHA: base, HEAD_SHA: git('rev-parse', 'HEAD') },
            encoding: 'utf8',
        });
    };
    return { root, write, run, git };
}

it('checks literal supported paths and defers unsupported names and files', () => {
    const f = fixture();
    f.write('src/space café.ts', 'export const value = 1;\n');
    f.write('src/unsafe[glob].ts', 'bad formatting\n');
    f.write('src/unsafe�.ts', 'bad formatting\n');
    f.write('src/ignored.js', 'bad formatting\n');
    rmSync(join(f.root, 'src/deleted.ts'));
    symlinkSync('original.ts', join(f.root, 'src/link.ts'));
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('All matched files use Prettier code style');
    expect(result.stdout).not.toContain('unsafe[glob].ts');
});

it('fails the entry point for changed formatting errors', () => {
    const f = fixture();
    f.write('src/space café.ts', 'export const value=1\n');
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('space café.ts');
});

it('fails the entry point for public lint errors after formatting passes', () => {
    const f = fixture();
    f.write('src/bad.ts', 'export const value = 1 as never;\n');
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('no-type-assertion-escape');
});

it('checks a rename destination and ignores its removed source', () => {
    const f = fixture();
    f.git('mv', 'src/original.ts', 'src/renamed.ts');
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('renamed.ts');
});
