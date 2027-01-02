import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { afterEach, expect, it } from 'vitest';

import {
    FORMAT_DIAGNOSTIC_BYTE_LIMIT,
    formattingGrowthWarnings,
    isFormattingTarget,
    shouldWarnFormattingGrowth,
    unsafeFormattingTarget,
} from '../formattingSizeAdvisory.ts';

import { spawnBoundedSync } from './helpers/boundedProcessTree.ts';

const repository = resolve(import.meta.dirname, '../..');
const entry = join(repository, 'scripts/prChangedFilePreflight.ts');
const roots: string[] = [];

/**
 * Ceiling for one process. A hung child fails within its bound with an error
 * naming its command, and a case's timeout is its process count times this, so
 * a loaded machine slows a case without failing it.
 */
const SPAWN_CEILING_MS = 10_000;
// The entry's tree: itself, 2 git reads of the diff, then 3 git target listings and 4 tools per batch.
const ENTRY_PROCESSES = 10;
const TWO_BATCH_ENTRY_PROCESSES = 17;
// At most 20 processes: 6 fixture git, 1 git mv (rename case), 3 run git and the entry's tree of 10.
const CASE_TIMEOUT_MS = 20 * SPAWN_CEILING_MS;
// Hosted suggestions add one formatter and one Git diff per suggested file.
const HOSTED_FORMAT_ENTRY_PROCESSES = ENTRY_PROCESSES + 2;
const HOSTED_FORMAT_CASE_TIMEOUT_MS = CASE_TIMEOUT_MS + 2 * SPAWN_CEILING_MS;
// 26 processes: 6 fixture git, 3 run git and the two-batch entry's tree of 17.
const TWO_BATCH_CASE_TIMEOUT_MS = 26 * SPAWN_CEILING_MS;

function sizes(entries: Record<string, number | undefined>): (objects: string[]) => Map<string, number | undefined> {
    return (objects) => new Map(objects.map((object) => [object, entries[object]]));
}

it('warns only for changed test blobs that cross the limit and grow', () => {
    expect(
        shouldWarnFormattingGrowth(
            'before',
            'after',
            sizes({ before: FORMAT_DIAGNOSTIC_BYTE_LIMIT, after: FORMAT_DIAGNOSTIC_BYTE_LIMIT + 1 })
        )
    ).toBe(true);
    expect(
        shouldWarnFormattingGrowth('before', 'after', sizes({ before: 1, after: FORMAT_DIAGNOSTIC_BYTE_LIMIT }))
    ).toBe(false);
    expect(
        shouldWarnFormattingGrowth(
            'before',
            'after',
            sizes({ before: FORMAT_DIAGNOSTIC_BYTE_LIMIT + 2, after: FORMAT_DIAGNOSTIC_BYTE_LIMIT + 1 })
        )
    ).toBe(false);
});

it('warns for new oversized blobs and suppresses unavailable or unchanged sizes', () => {
    expect(shouldWarnFormattingGrowth(undefined, 'after', sizes({ after: FORMAT_DIAGNOSTIC_BYTE_LIMIT + 1 }))).toBe(
        true
    );
    expect(shouldWarnFormattingGrowth('same', 'same', sizes({ same: FORMAT_DIAGNOSTIC_BYTE_LIMIT + 1 }))).toBe(false);
    expect(shouldWarnFormattingGrowth('before', 'after', sizes({ before: undefined, after: undefined }))).toBe(false);
    expect(shouldWarnFormattingGrowth('missing', 'after', sizes({ after: FORMAT_DIAGNOSTIC_BYTE_LIMIT + 1 }))).toBe(
        false
    );
});

it('uses byte counts for multibyte content and excludes production paths', () => {
    const multibyte = Buffer.byteLength('é'.repeat(FORMAT_DIAGNOSTIC_BYTE_LIMIT / 2 + 1), 'utf8');
    expect(
        shouldWarnFormattingGrowth('before', 'after', sizes({ before: FORMAT_DIAGNOSTIC_BYTE_LIMIT, after: multibyte }))
    ).toBe(true);
    expect(isFormattingTarget('scripts/__tests__/prChangedFilePreflight.spec.ts')).toBe(true);
    expect(isFormattingTarget('src/production.ts')).toBe(true);
    expect(isFormattingTarget('crates/native/src/production.rs')).toBe(false);
    expect(unsafeFormattingTarget('src/unsafe[glob].ts')).toBe(true);
    expect(
        formattingGrowthWarnings(
            [
                {
                    path: 'scripts/__tests__/large.ts',
                    category: 'test',
                    old: { oid: 'old', mode: '100644' },
                    next: { oid: 'next', mode: '100644' },
                },
                {
                    path: 'scripts/__tests__/unsafe[glob].ts',
                    category: 'test',
                    old: { oid: 'old', mode: '100644' },
                    next: { oid: 'next', mode: '100644' },
                },
                {
                    path: 'scripts/__tests__/link.ts',
                    category: 'test',
                    old: { oid: 'old', mode: '120000' },
                    next: { oid: 'next', mode: '100644' },
                },
                {
                    path: 'scripts/__tests__/new-link.ts',
                    category: 'test',
                    next: { oid: 'next', mode: '120000' },
                },
                {
                    path: 'scripts/__tests__/regular-link.ts',
                    category: 'test',
                    old: { oid: 'old', mode: '100644' },
                    next: { oid: 'next', mode: '120000' },
                },
                {
                    path: 'src/production.ts',
                    category: 'production',
                    old: { oid: 'old', mode: '100644' },
                    next: { oid: 'next', mode: '100644' },
                },
            ],
            new Map([
                ['old', FORMAT_DIAGNOSTIC_BYTE_LIMIT],
                ['next', FORMAT_DIAGNOSTIC_BYTE_LIMIT + 1],
            ])
        )
    ).toEqual(['scripts/__tests__/large.ts']);
});

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'preflight-'));
    roots.push(root);
    for (const file of [
        '.oxlint-plugins.json',
        '.oxlintrc.json',
        '.oxlint-quality.json',
        '.oxlint-preflight-native.json',
        '.oxlint-preflight-quality.json',
        '.prettierignore',
        '.prettierrc',
    ]) {
        cpSync(join(repository, file), join(root, file));
    }
    mkdirSync(join(root, 'scripts/lint'), { recursive: true });
    cpSync(join(repository, 'scripts/lint/sourdaw.mjs'), join(root, 'scripts/lint/sourdaw.mjs'));
    cpSync(join(repository, 'scripts/oxlintCraft'), join(root, 'scripts/oxlintCraft'), { recursive: true });
    writeFileSync(join(root, 'oxlint-quality-baseline.json'), '{}');
    symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'));
    writeFileSync(join(root, '.gitignore'), 'node_modules\n');
    const git = (...args: string[]) => {
        const result = spawnBoundedSync('git', args, { cwd: root, encoding: 'utf8' }, SPAWN_CEILING_MS);
        if (result.status !== 0) {
            throw new Error(`\`git ${args.join(' ')}\` failed: ${result.stderr}`);
        }
        return result.stdout.trim();
    };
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
    const run = (entryProcesses = ENTRY_PROCESSES, environment: NodeJS.ProcessEnv = {}) => {
        git('add', '-A');
        git('commit', '-qm', 'change');
        const env = {
            ...process.env,
            GITHUB_ACTIONS: 'false',
            ...environment,
            BASE_SHA: base,
            HEAD_SHA: git('rev-parse', 'HEAD'),
        };
        const options = { cwd: root, env, encoding: 'utf8' } as const;
        return spawnBoundedSync('node', [entry], options, entryProcesses * SPAWN_CEILING_MS);
    };
    return { root, write, run, git };
}

it(
    'checks literal supported paths and defers unsupported names and files',
    () => {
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
        expect(result.stdout).not.toContain('src/ignored.js');
        expect(result.stdout).not.toContain('unsafe[glob].ts');
    },
    CASE_TIMEOUT_MS
);

it(
    'checks direct E2E TypeScript while deferring unsupported test paths',
    () => {
        const f = fixture();
        f.write('tests/e2e/clean.ts', 'export const value = 1;\n');
        f.write('tests/e2e/ignored.js', 'bad formatting\n');
        f.write('tests/e2e/ignored.tsx', 'bad formatting\n');
        f.write('tests/unit/ignored.ts', 'bad formatting\n');
        const result = f.run();
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain('All matched files use Prettier code style');
    },
    CASE_TIMEOUT_MS
);

it(
    'reports hosted formatting suggestions without changing the source',
    () => {
        const f = fixture();
        f.write('src/space café.ts', 'export const value=1\n');
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('[warn] src/space café.ts');
        expect(result.stderr).toContain('preflight failed:\nprettier: preflight command failed: prettier');
        expect(output).toContain('Prettier suggestion for "src/space café.ts", line 1');
        expect(output).toContain('  + "export const value = 1;"');
        expect(readFileSync(join(f.root, 'src/space café.ts'), 'utf8')).toBe('export const value=1\n');
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'reports when hosted formatting suggestions are omitted for oversized input',
    () => {
        const f = fixture();
        const source = `export const value = 1;${' '.repeat(65 * 1024)}\n`;
        f.write('src/oversized.ts', source);
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('[warn] src/oversized.ts');
        expect(output).toContain(
            'Prettier suggestion omitted for "src/oversized.ts": file exceeds the 64 KiB diagnostic input limit.'
        );
        expect(readFileSync(join(f.root, 'src/oversized.ts'), 'utf8')).toBe(source);
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'escapes supported format characters in oversized suggestion notices',
    () => {
        const f = fixture();
        const formatCharacter = String.fromCodePoint(0x200b);
        const filename = `src/oversized${formatCharacter}.ts`;
        const source = `export const value = 1;${' '.repeat(65 * 1024)}\n`;
        f.write(filename, source);
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain(`[warn] ${filename}`);
        expect(output).toContain(
            'Prettier suggestion omitted for "src/oversized\\u{200b}.ts": file exceeds the 64 KiB diagnostic input limit.'
        );
        expect(output).not.toContain(
            `Prettier suggestion omitted for "${filename}": file exceeds the 64 KiB diagnostic input limit.`
        );
        expect(readFileSync(join(f.root, filename), 'utf8')).toBe(source);
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'limits oversized hosted suggestion notices to three files',
    () => {
        const f = fixture();
        const source = `export const value = 1;${' '.repeat(65 * 1024)}\n`;
        const names = ['a', 'b', 'c', 'd'];
        for (const name of names) {
            f.write(`src/${name}.ts`, source);
        }
        const result = f.run(ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        for (const name of names) {
            expect(output).toContain(`[warn] src/${name}.ts`);
        }
        expect(output.match(/Prettier suggestion omitted for /gu) ?? []).toHaveLength(3);
        for (const name of names.slice(0, 3)) {
            expect(output).toContain(
                `Prettier suggestion omitted for "src/${name}.ts": file exceeds the 64 KiB diagnostic input limit.`
            );
        }
        expect(output).not.toContain(
            'Prettier suggestion omitted for "src/d.ts": file exceeds the 64 KiB diagnostic input limit.'
        );
        for (const name of names) {
            expect(readFileSync(join(f.root, `src/${name}.ts`), 'utf8')).toBe(source);
        }
    },
    CASE_TIMEOUT_MS
);

it(
    'keeps formatting diagnostics unchanged outside GitHub Actions',
    () => {
        const f = fixture();
        f.write('src/space café.ts', 'export const value=1\n');
        const result = f.run();
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('[warn] src/space café.ts');
        expect(output).toContain("Format the listed files with:\npnpm exec prettier --write -- 'src/space café.ts'");
        expect(output).not.toContain('Prettier suggestion for');
    },
    CASE_TIMEOUT_MS
);

it(
    'prints a formatting repair command in hosted mode with unquoted safe paths and quoted spaced paths',
    () => {
        const f = fixture();
        f.write('src/alpha.ts', 'export const alpha=1\n');
        f.write('src/beta.ts', 'export const beta=2\n');
        f.write('src/space café.ts', 'export const gamma=3\n');
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES + 4, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain(
            "Format the listed files with:\npnpm exec prettier --write -- src/alpha.ts src/beta.ts 'src/space café.ts'"
        );
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS + 4 * SPAWN_CEILING_MS
);

it(
    'reports a later hosted formatting region after an earlier line-count change',
    () => {
        const f = fixture();
        const settings = [
            `first: '${'a'.repeat(35)}'`,
            `second: '${'b'.repeat(35)}'`,
            `third: '${'c'.repeat(35)}'`,
            `fourth: '${'d'.repeat(35)}'`,
        ].join(', ');
        const source = [
            `export const settings={${settings}}`,
            'export const one = 1;',
            'export const two = 2;',
            'export const three = 3;',
            'export const four = 4;',
            'export const five = 5;',
            'export const six = 6;',
            'export const later=2',
            '',
        ].join('\n');
        f.write('src/regions.ts', source);
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stdout + result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(result.stderr).toContain('preflight failed:\nprettier: preflight command failed: prettier');
        expect(output).toContain('  - "export const later=2"');
        expect(output).toContain('  + "export const later = 2;"');
        expect(output).toMatch(/@@ -8(?:,1)? \+13(?:,1)? @@/u);
        expect(readFileSync(join(f.root, 'src/regions.ts'), 'utf8')).toBe(source);
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'does not interpret Unicode separators in hosted source as Git hunk headers',
    () => {
        const f = fixture();
        const separator = String.fromCodePoint(0x2028);
        const source = [
            `export const value=\`prefix${separator}@@ -999 +999 @@suffix\``,
            'export const one = 1;',
            'export const two = 2;',
            'export const three = 3;',
            'export const four = 4;',
            'export const later=2',
            '',
        ].join('\n');
        f.write('src/separator.ts', source);
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).not.toContain('  @@ -999,1 +999,1 @@');
        expect(output).toContain('u{2028}');
        expect(output).toContain('  + "export const later = 2;"');
        expect(readFileSync(join(f.root, 'src/separator.ts'), 'utf8')).toBe(source);
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'limits hosted suggestions to three regions and four lines per side',
    () => {
        const f = fixture();
        const source = [
            ...Array.from({ length: 5 }, (_, index) => `export const first${index}=${index}`),
            'export const stableOne = 1;',
            'export const second=2',
            'export const stableTwo = 2;',
            'export const third=3',
            'export const stableThree = 3;',
            'export const fourth=4',
            '',
        ].join('\n');
        f.write('src/regions.ts', source);
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('[additional lines truncated]');
        expect(output).toContain('[additional regions truncated]');
        expect(output).toContain('  + "export const third = 3;"');
        expect(output).not.toContain('  + "export const fourth = 4;"');
        expect(readFileSync(join(f.root, 'src/regions.ts'), 'utf8')).toBe(source);
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'bounds escaped hosted suggestion output across files',
    () => {
        const f = fixture();
        const text = String.fromCodePoint(0x200b).repeat(220);
        const source = Array.from({ length: 5 }, (_, index) => `export const value${index}= '${text}'`).join('\n');
        const oversizedSource = `export const value = 1;${' '.repeat(65 * 1024)}\n`;
        f.write('src/a.ts', oversizedSource);
        for (const name of ['b', 'c', 'd']) {
            f.write(`src/${name}.ts`, source);
        }
        const result = f.run(ENTRY_PROCESSES + 6, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stderr);
        const suggestions = output
            .split('\n')
            .filter((line) => /^Prettier suggestion (?:omitted )?for |^ {2}(?:[-+]|@@|…|\[)/u.test(line));
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('[suggestion output truncated]');
        expect(suggestions.join('\n')).toContain(
            'Prettier suggestion omitted for "src/a.ts": file exceeds the 64 KiB diagnostic input limit.'
        );
        expect(suggestions.join('\n')).toContain('u{200b}');
        expect(suggestions.join('\n')).not.toContain(String.fromCodePoint(0x200b));
        expect(Buffer.byteLength(suggestions.join('\n'))).toBeLessThanOrEqual(16 * 1024);
    },
    CASE_TIMEOUT_MS + 6 * SPAWN_CEILING_MS
);

it(
    'suggests formatting for only three hosted files',
    () => {
        const f = fixture();
        for (const name of ['a', 'b', 'c', 'd']) {
            f.write(`src/${name}.ts`, 'export const value=1\n');
        }
        const result = f.run(ENTRY_PROCESSES + 6, { GITHUB_ACTIONS: 'true' });
        const output = stripVTControlCharacters(result.stderr);
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        for (const name of ['a', 'b', 'c']) {
            expect(output).toContain(`Prettier suggestion for "src/${name}.ts"`);
        }
        expect(output).not.toContain('Prettier suggestion for "src/d.ts"');
    },
    CASE_TIMEOUT_MS + 6 * SPAWN_CEILING_MS
);

it(
    'does not suggest formatting or print a repair command for hosted parser errors',
    () => {
        const f = fixture();
        f.write('src/broken.ts', 'export const =\n');
        const result = f.run(ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = result.stdout + result.stderr;
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('SyntaxError');
        expect(output).not.toContain('Prettier suggestion for');
        expect(output).not.toContain('pnpm exec prettier --write');
    },
    CASE_TIMEOUT_MS
);

it(
    'escapes legacy workflow markers in hosted formatting suggestions',
    () => {
        const f = fixture();
        f.write('src/marker.ts', 'export const value="##[warning]benign"\n');
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = result.stdout + result.stderr;
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('Prettier suggestion for "src/marker.ts", line 1');
        expect(output).toContain('\\u0023#[warning]benign');
        expect(output).not.toContain('##[warning]');
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'suggests a missing terminal newline in hosted formatting output',
    () => {
        const f = fixture();
        f.write('src/newline.ts', 'export const value = 1;');
        const result = f.run(HOSTED_FORMAT_ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        const output = result.stdout + result.stderr;
        expect(result.error).toBeUndefined();
        expect(result.status, output).toBe(1);
        expect(output).toContain('Prettier suggestion for "src/newline.ts", line 2');
        expect(output).toContain('  - "export const value = 1;"');
        expect(output).toContain('  + "export const value = 1;"');
        expect(output).toContain('[terminal newline added]');
        expect(readFileSync(join(f.root, 'src/newline.ts'), 'utf8')).toBe('export const value = 1;');
    },
    HOSTED_FORMAT_CASE_TIMEOUT_MS
);

it(
    'streams oversized hosted formatter stderr without failing a clean check',
    () => {
        const f = fixture();
        rmSync(join(f.root, '.prettierrc'));
        f.write(
            '.prettierrc.cjs',
            "process.stderr.write('x'.repeat(2 * 1024 * 1024) + '\\nformatter-stderr-end\\n');\nmodule.exports = {};\n"
        );
        f.write('src/clean.ts', 'export const value = 1;\n');
        const result = f.run(ENTRY_PROCESSES, { GITHUB_ACTIONS: 'true' });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        expect(result.stderr.length).toBeGreaterThan(2 * 1024 * 1024);
        expect(result.stderr).toContain('\nformatter-stderr-end\n');
        expect(result.stderr).not.toContain('Prettier suggestion for');
    },
    CASE_TIMEOUT_MS
);

it(
    'fails the entry point for public lint errors after formatting passes',
    () => {
        const f = fixture();
        f.write('src/bad.ts', 'export const value = 1 as never;\n');
        const result = f.run();
        expect(result.status).not.toBe(0);
        expect(result.stdout + result.stderr).toContain('no-type-assertion-escape');
    },
    CASE_TIMEOUT_MS
);

it(
    'rejects a silent catch in nested E2E TypeScript',
    () => {
        const f = fixture();
        f.write(
            'tests/e2e/helpers/fixture.ts',
            "export function check() {\n    try {\n        throw new Error('failure');\n    } catch {\n        // ignored\n    }\n}\n"
        );
        const result = f.run();
        expect(result.status).not.toBe(0);
        expect(result.stdout + result.stderr).toContain('no-silent-catch');
    },
    CASE_TIMEOUT_MS
);

it(
    'checks a rename destination and ignores its removed source',
    () => {
        const f = fixture();
        f.git('mv', 'src/original.ts', 'src/renamed.ts');
        const result = f.run();
        expect(result.status).not.toBe(0);
        expect(result.stdout + result.stderr).toContain('renamed.ts');
    },
    CASE_TIMEOUT_MS
);

it.each([
    ['curly', 'export function check(value: boolean) {\n    if (value) return 1;\n    return 0;\n}\n', 'curly'],
    ['nested ternary', 'export const check = (a: boolean, b: boolean) => (a ? 1 : b ? 2 : 3);\n', 'no-nested-ternary'],
    [
        'craft',
        'export const check = (value: number[]) => [...value].map((item) => item);\n',
        'no-spread-clone-array-method',
    ],
])(
    'rejects formatter-clean %s violations',
    (_name, code, rule) => {
        const f = fixture();
        f.write('scripts/__tests__/fixture.ts', code);
        const result = f.run();
        expect(result.status).not.toBe(0);
        expect(result.stdout + result.stderr).toContain(rule);
    },
    CASE_TIMEOUT_MS
);

it.each([
    [1, 1, 0],
    [1, 2, 1],
])(
    'admits %i recorded craft findings only up to the observed count %i',
    (allowed, actual, expected) => {
        const f = fixture();
        f.write(
            'oxlint-quality-baseline.json',
            JSON.stringify({
                'src/craft.ts': { 'sourdaw-craft/no-spread-clone-array-method': { count: allowed } },
            })
        );
        f.write(
            'src/craft.ts',
            Array.from(
                { length: actual },
                (_, i) => `export const check${i} = (value: number[]) => [...value].map((item) => item);\n`
            ).join('')
        );
        const result = f.run();
        expect(result.status, result.stdout + result.stderr).toBe(expected);
    },
    CASE_TIMEOUT_MS
);

it(
    'admits a missing type-aware quality count in the partial observation',
    () => {
        const f = fixture();
        f.write(
            'oxlint-quality-baseline.json',
            JSON.stringify({
                'src/clean.ts': { 'typescript/switch-exhaustiveness-check': { count: 1 } },
            })
        );
        f.write('src/clean.ts', 'export const value = 1;\n');
        const result = f.run();
        expect(result.status, result.stdout + result.stderr).toBe(0);
    },
    CASE_TIMEOUT_MS
);

it(
    'runs every stage after a failure and names each failed stage once at the end',
    () => {
        const f = fixture();
        f.write('src/format.ts', 'export const value=1\n');
        f.write(
            'src/lint.ts',
            [
                'export const value = 1 as never;',
                'export const copy = (items: number[]) => [...items].map((item) => item);',
                'export function check(flag: boolean) {',
                '    if (flag) return 1;',
                '    return 0;',
                '}',
                '',
            ].join('\n')
        );
        const result = f.run();
        const output = result.stdout + result.stderr;
        expect(result.status, output).toBe(1);
        expect(output).toContain('src/format.ts');
        expect(output).toContain('curly');
        expect(output).toContain('no-type-assertion-escape');
        expect(output).toContain('no-spread-clone-array-method');
        expect(result.stderr).toContain(
            [
                'preflight failed:',
                'prettier: preflight command failed: prettier',
                'native oxlint: preflight command failed: oxlint',
                'public oxlint: preflight command failed: oxlint',
                'quality: preflight quality failed',
            ].join('\n')
        );
    },
    CASE_TIMEOUT_MS
);

it(
    'fails for stages that cannot complete and still runs the stages between them',
    () => {
        const f = fixture();
        f.write('.oxlint-preflight-native.json', '{');
        f.write('.oxlint-preflight-quality.json', '{');
        f.write('src/bad.ts', 'export const value = 1 as never;\n');
        const result = f.run();
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stdout).toContain('no-type-assertion-escape');
        expect(result.stderr).toContain(
            [
                'preflight failed:',
                'native oxlint: preflight command failed: oxlint',
                'public oxlint: preflight command failed: oxlint',
                'quality: Oxlint quality report is not valid JSON',
            ].join('\n')
        );
    },
    CASE_TIMEOUT_MS
);

it(
    'checks every batch and says which batch failed',
    () => {
        const f = fixture();
        // 30 paths of 610 bytes each exceed one 16000-byte batch: 26 in the first, 4 in the second.
        const directory = `src/${'a'.repeat(200)}/${'b'.repeat(200)}`;
        for (let index = 0; index < 30; index++) {
            const name = `${'c'.repeat(200)}${String(index).padStart(2, '0')}`;
            const contents = index === 0 || index === 29 ? 'export const value=1\n' : 'export const value = 1;\n';
            f.write(`${directory}/${name}.ts`, contents);
        }
        const result = f.run(TWO_BATCH_ENTRY_PROCESSES);
        expect(result.status, result.stdout + result.stderr).toBe(1);
        expect(result.stderr).toContain(
            [
                'preflight failed:',
                'prettier (batch 1 of 2): preflight command failed: prettier',
                'prettier (batch 2 of 2): preflight command failed: prettier',
            ].join('\n')
        );
    },
    TWO_BATCH_CASE_TIMEOUT_MS
);

it(
    'fails preflight when a PR adds an over-floor Rust production file',
    () => {
        const overFloor = fixture();
        overFloor.write('scripts/rustSizeCeilings.json', '{}\n');
        overFloor.git('add', 'scripts/rustSizeCeilings.json');
        overFloor.git('commit', '-qm', 'seed rust ceilings');
        overFloor.write('crates/demo/src/lib.rs', 'fn item() {}\n'.repeat(601));
        const overFloorResult = overFloor.run();
        expect(overFloorResult.error).toBeUndefined();
        expect(overFloorResult.status).toBe(1);
        expect(overFloorResult.stderr).toContain(
            'crates/demo/src/lib.rs: 601 production lines exceeds the 600-line limit'
        );
        expect(overFloorResult.stderr).toContain('rust size ceilings: rust size ceilings failed');
    },
    23 * SPAWN_CEILING_MS
);

it(
    'fails preflight when a PR raises a Rust ceiling',
    () => {
        const raised = fixture();
        raised.write('crates/demo/src/lib.rs', 'fn item() {}\n'.repeat(650));
        raised.write('scripts/rustSizeCeilings.json', '{\n    "crates/demo/src/lib.rs": 700\n}\n');
        raised.git('add', '.');
        raised.git('commit', '-qm', 'seed rust ceilings');
        const seedSha = raised.git('rev-parse', 'HEAD');
        raised.write('scripts/rustSizeCeilings.json', '{\n    "crates/demo/src/lib.rs": 750\n}\n');
        raised.git('add', '-A');
        raised.git('commit', '-qm', 'raise rust ceiling');
        const headSha = raised.git('rev-parse', 'HEAD');
        const raisedResult = spawnBoundedSync(
            'node',
            [entry],
            {
                cwd: raised.root,
                env: { ...process.env, GITHUB_ACTIONS: 'false', BASE_SHA: seedSha, HEAD_SHA: headSha },
                encoding: 'utf8',
            },
            ENTRY_PROCESSES * SPAWN_CEILING_MS
        );
        expect(raisedResult.error).toBeUndefined();
        expect(raisedResult.status).toBe(1);
        expect(raisedResult.stderr).toContain('crates/demo/src/lib.rs: ceiling raised from 700 to 750');
        expect(raisedResult.stderr).toContain('rust size ceilings: rust size ceilings failed');
    },
    24 * SPAWN_CEILING_MS
);
