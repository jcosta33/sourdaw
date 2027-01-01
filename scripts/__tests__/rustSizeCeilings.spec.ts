import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
    countRustProductionLines,
    describeRustSizeBaselineGrowth,
    describeRustSizeCeilingViolation,
    findRecordedRustSizeCeilingFindings,
    findRustSizeBaselineGrowth,
    findRustSizeCeilingViolations,
    isMeasuredRustProductionPath,
    isRustSizeCeilingTriggerPath,
    listRustProductionFiles,
    parseRustSizeCeilingsText,
    RUST_SIZE_CEILINGS_PATH,
    rustSizeBaselineFindings,
} from '../rustSizeCeilings.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const cliEntry = join(repositoryRoot, 'scripts/rustSizeCeilings.ts');
const CHILD_TIMEOUT_MS = 10_000;
const roots: string[] = [];

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function createRepoFixture() {
    const root = mkdtempSync(join(tmpdir(), 'rust-size-ceilings-'));
    roots.push(root);
    const write = (relPath: string, contents: string) => {
        const destination = join(root, relPath);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, contents);
    };
    const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS }).trim();
    const commit = (message: string) => {
        git('add', '-A');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', message);
        return git('rev-parse', 'HEAD');
    };
    const writeCeilings = (ceilings: Record<string, number>) => {
        write(RUST_SIZE_CEILINGS_PATH, `${JSON.stringify(ceilings, null, 4)}\n`);
    };
    return { root, write, writeCeilings, git, commit };
}

describe('Rust production path classification', () => {
    it.each([
        ['crates/daw-dsp/src/lib.rs', true],
        ['crates/daw-dsp/src/proof/parameter_registry.rs', true],
        ['crates/foo/src/testing_helpers.rs', true],
        ['crates/daw-dsp/tests/parity.rs', false],
        ['crates/daw-dsp/benches/quantum.rs', false],
        ['crates/daw-dsp/examples/demo.rs', false],
        ['crates/sourdaw-native/src/commands/engine_transport/tests/projection.rs', false],
        ['crates/foo/src/bar_tests/helpers.rs', false],
        ['crates/foo/src/tests.rs', false],
        ['crates/foo/src/foo_tests.rs', false],
        ['crates/foo/src/foo_test.rs', false],
        ['src/app.ts', false],
        ['tools/helper.rs', false],
    ])('isMeasuredRustProductionPath(%s) === %s', (path, expected) => {
        expect(isMeasuredRustProductionPath(path)).toBe(expected);
    });

    it.each([
        ['crates/daw-dsp/src/lib.rs', true],
        ['crates/daw-dsp/tests/parity.rs', true],
        ['scripts/rustSizeCeilings.json', true],
        ['scripts/rustSizeCeilings.ts', true],
        ['src/app.ts', false],
        ['README.md', false],
    ])('isRustSizeCeilingTriggerPath(%s) === %s', (path, expected) => {
        expect(isRustSizeCeilingTriggerPath(path)).toBe(expected);
    });
});

describe('countRustProductionLines', () => {
    it('handles empty files, BOM, CRLF, and trailing newlines like wc -l', () => {
        expect(countRustProductionLines('empty.rs', '')).toBe(0);
        expect(countRustProductionLines('plain.rs', 'fn a() {}\nfn b() {}\n')).toBe(2);
        expect(countRustProductionLines('no_eol.rs', 'fn a() {}\nfn b() {}')).toBe(2);
        expect(countRustProductionLines('bom_crlf.rs', '\uFEFFfn a() {}\r\nfn b() {}\r\n')).toBe(2);
    });

    it('excludes inline #[cfg(test)] mod blocks while preserving surrounding production lines', () => {
        const source = [
            'fn before() {}',
            '#[cfg(test)]',
            '// comment between cfg and attr',
            '#[allow(dead_code)]',
            'pub(crate) mod tests {',
            '    #[test]',
            '    fn t() {',
            '        let a = "}";',
            '        let b = r#"}"#;',
            '        let c = br#"}"#;',
            "        let ch = '}';",
            "        let escaped = '\\'';",
            "        let quote = '\"';",
            "        let byte = b'}';",
            '        // }',
            '        /* nested /* } */ } */',
            '    }',
            '}',
            'fn after() {}',
            '',
        ].join('\n');
        expect(countRustProductionLines('module.rs', source)).toBe(2);
    });

    it('supports multiple #[cfg(test)] modules and anti-bypass empty test module followed by production code', () => {
        const source = [
            '#[cfg(test)] mod bypass {}',
            'fn prod_one() {}',
            '#[cfg(test)]',
            'mod first_tests { fn t1() {} }',
            'fn prod_two() {}',
            '#[cfg(test)]',
            'mod second_tests {',
            '    fn t2() {}',
            '}',
            'fn prod_three() {}',
            '',
        ].join('\n');
        expect(countRustProductionLines('multi.rs', source)).toBe(3);
    });

    it('counts same-line production code before #[cfg(test)] or after the closing brace of #[cfg(test)] mod', () => {
        expect(countRustProductionLines('same_line_before.rs', 'fn prod_1() {} #[cfg(test)] mod t1 {}\n')).toBe(1);
        const sameLineAfter = ['#[cfg(test)]', 'mod tests {', '    fn t() {}', '} fn prod_after() {}', ''].join('\n');
        expect(countRustProductionLines('same_line_after.rs', sameLineAfter)).toBe(1);
    });

    it('keeps non-module #[cfg(test)] items and later production lines counted', () => {
        const source = [
            '#[cfg(test)]',
            'use std::collections::HashMap;',
            '#[cfg(test)]',
            'mod external_tests;',
            'struct S {',
            '    #[cfg(test)]',
            '    flag: bool,',
            '}',
            '#[cfg(test)]',
            'pub(crate) fn test_helper() {',
            '    let x = 1;',
            '}',
            'fn real_production() {}',
            '',
        ].join('\n');
        expect(countRustProductionLines('non_mod.rs', source)).toBe(13);
    });

    it('ignores #[cfg(test)] inside comments, strings, and raw strings', () => {
        const source = [
            '// #[cfg(test)] mod fake {',
            '/* #[cfg(test)] mod fake { */',
            'const A: &str = "#[cfg(test)] mod fake {";',
            'const B: &str = r#"#[cfg(test)] mod fake {"#;',
            'fn prod() {}',
            '',
        ].join('\n');
        expect(countRustProductionLines('strings.rs', source)).toBe(5);
    });

    it('throws naming the path on an unclosed #[cfg(test)] module', () => {
        const source = 'fn prod() {}\n#[cfg(test)]\nmod tests {\n    fn unclosed() {\n';
        expect(() => countRustProductionLines('crates/a/src/broken.rs', source)).toThrow(
            'crates/a/src/broken.rs: unclosed #[cfg(test)] module.'
        );
    });
});

describe('findRustSizeCeilingViolations and live checks', () => {
    it('classifies all Rust size-ceiling violation kinds', () => {
        const violations = findRustSizeCeilingViolations({
            productionFiles: [
                'crates/a/src/over_floor.rs',
                'crates/a/src/over_ceiling.rs',
                'crates/a/src/stale.rs',
                'crates/a/src/unneeded.rs',
                'crates/a/src/below_floor.rs',
                'crates/a/src/ok.rs',
            ],
            ceilings: {
                'crates/a/src/over_ceiling.rs': 700,
                'crates/a/src/stale.rs': 850,
                'crates/a/src/unneeded.rs': 650,
                'crates/a/src/below_floor.rs': 599,
                'crates/a/src/ok.rs': 700,
                'crates/a/tests/integration.rs': 700,
                'crates/a/src/missing.rs': 700,
            },
            lineCount: (path) => {
                const counts: Record<string, number> = {
                    'crates/a/src/over_floor.rs': 601,
                    'crates/a/src/over_ceiling.rs': 701,
                    'crates/a/src/stale.rs': 650,
                    'crates/a/src/unneeded.rs': 600,
                    'crates/a/src/below_floor.rs': 620,
                    'crates/a/src/ok.rs': 650,
                };
                return counts[path] ?? 0;
            },
        });
        expect(violations).toEqual([
            { kind: 'over-floor', path: 'crates/a/src/over_floor.rs', lines: 601 },
            { kind: 'over-ceiling', path: 'crates/a/src/over_ceiling.rs', lines: 701, ceiling: 700 },
            { kind: 'stale-ceiling', path: 'crates/a/src/stale.rs', lines: 650, ceiling: 850 },
            { kind: 'unneeded-ceiling', path: 'crates/a/src/unneeded.rs', lines: 600 },
            { kind: 'below-floor', path: 'crates/a/src/below_floor.rs', ceiling: 599 },
            { kind: 'non-production-ceiling', path: 'crates/a/tests/integration.rs' },
            { kind: 'missing-file-ceiling', path: 'crates/a/src/missing.rs' },
        ]);
        const messages = violations.map(describeRustSizeCeilingViolation);
        expect(messages[0]).toContain('new files are never added');
        expect(messages[1]).toContain('another PR also grew this file on main');
        expect(messages[2]).toContain('lower it to 700');
        expect(messages[3]).toContain('remove its entry');
    });

    it('returns no findings when neither crates/ nor scripts/rustSizeCeilings.json exists', () => {
        const fixture = createRepoFixture();
        fixture.write('src/app.ts', 'export const ok = 1;\n');
        expect(findRecordedRustSizeCeilingFindings(fixture.root)).toEqual([]);
    });

    it('fails closed when crates/ exists without scripts/rustSizeCeilings.json', () => {
        const fixture = createRepoFixture();
        fixture.write('crates/a/src/lib.rs', 'fn a() {}\n');
        expect(findRecordedRustSizeCeilingFindings(fixture.root)).toEqual([
            'scripts/rustSizeCeilings.json: missing Rust size ceilings file.',
        ]);
    });

    it('skips target/, dot directories, and non-production files when listing', () => {
        const fixture = createRepoFixture();
        fixture.write('crates/a/src/lib.rs', 'fn a() {}\n'.repeat(600));
        fixture.write('crates/a/tests/big.rs', 'fn t() {}\n'.repeat(900));
        fixture.write('crates/a/benches/big.rs', 'fn b() {}\n'.repeat(900));
        fixture.write('crates/a/target/gen.rs', 'fn g() {}\n'.repeat(900));
        fixture.write('crates/.hidden/ignored.rs', 'fn h() {}\n'.repeat(900));
        fixture.writeCeilings({});
        expect(listRustProductionFiles(fixture.root)).toEqual(['crates/a/src/lib.rs']);
        expect(findRecordedRustSizeCeilingFindings(fixture.root)).toEqual([]);
    });

    it('rejects unsorted, duplicate, unreadable, and mismatched entries in scripts/rustSizeCeilings.json', () => {
        const fixture = createRepoFixture();
        fixture.write('crates/a/src/lib.rs', 'fn a() {}\n'.repeat(650));
        fixture.write('crates/b/src/lib.rs', 'fn b() {}\n'.repeat(650));
        fixture.write(
            RUST_SIZE_CEILINGS_PATH,
            '{\n    "crates/b/src/lib.rs": 700,\n    "crates/a/src/lib.rs": 700,\n    "crates/a/src/lib.rs": 700,\n  "bad": 1\n}\n'
        );
        const findings = findRecordedRustSizeCeilingFindings(fixture.root);
        expect(findings.some((f) => f.includes('unreadable ceiling line'))).toBe(true);
        expect(findings.some((f) => f.includes('duplicate key'))).toBe(true);
        expect(findings.some((f) => f.includes('ceiling keys must be sorted'))).toBe(true);
        expect(() => parseRustSizeCeilingsText('[]')).toThrow('must be one flat object');
    });
});

describe('isolated unit helper imports', () => {
    it('imports the helper when argv[1] is context JSON', () => {
        const helper = pathToFileURL(join(repositoryRoot, 'scripts/runIsolatedUnitShard.ts')).href;
        const result = spawnSync(
            process.execPath,
            [
                '-e',
                'import(process.argv[2]).then(module => console.log(typeof module.runUnitPhase));',
                '{"uid":12345}',
                helper,
            ],
            { cwd: repositoryRoot, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS }
        );
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout.trim()).toBe('function');
    });
});

describe('rustSizeBaselineFindings and CLI', () => {
    it('detects added ceilings, raised ceilings, and over-floor removals', () => {
        const growth = findRustSizeBaselineGrowth(
            { 'crates/a/src/lib.rs': 700, 'crates/b/src/lib.rs': 700 },
            { 'crates/a/src/lib.rs': 750, 'crates/c/src/lib.rs': 700 },
            { 'crates/b/src/lib.rs': 650 }
        );
        expect(describeRustSizeBaselineGrowth(growth)).toEqual([
            'crates/c/src/lib.rs: new ceiling in scripts/rustSizeCeilings.json; no file is ever added to scripts/rustSizeCeilings.json.',
            'crates/a/src/lib.rs: ceiling raised from 700 to 750 in scripts/rustSizeCeilings.json; ceilings are never raised.',
            'crates/b/src/lib.rs: ceiling removed from scripts/rustSizeCeilings.json while still over 600 production lines.',
        ]);
    });

    it(
        'rejects adding or raising ceilings while allowing lowering or removing burned-down ceilings',
        { timeout: 4 * CHILD_TIMEOUT_MS + 10_000 },
        () => {
            const fixture = createRepoFixture();
            fixture.git('init', '-q');
            fixture.write('crates/a/src/lib.rs', 'fn a() {}\n'.repeat(650));
            fixture.write('crates/b/src/lib.rs', 'fn b() {}\n'.repeat(650));
            fixture.writeCeilings({ 'crates/a/src/lib.rs': 750, 'crates/b/src/lib.rs': 700 });
            const base = fixture.commit('base');

            fixture.write('crates/a/src/lib.rs', 'fn a() {}\n'.repeat(620));
            fixture.write('crates/b/src/lib.rs', 'fn b() {}\n'.repeat(590));
            fixture.writeCeilings({ 'crates/a/src/lib.rs': 670 });
            expect(rustSizeBaselineFindings(fixture.root, base)).toEqual([]);
            expect(findRecordedRustSizeCeilingFindings(fixture.root)).toEqual([]);

            fixture.writeCeilings({
                'crates/a/src/lib.rs': 760,
                'crates/b/src/lib.rs': 700,
                'crates/c/src/lib.rs': 650,
            });
            expect(rustSizeBaselineFindings(fixture.root, base)).toEqual([
                'crates/c/src/lib.rs: new ceiling in scripts/rustSizeCeilings.json; no file is ever added to scripts/rustSizeCeilings.json.',
                'crates/a/src/lib.rs: ceiling raised from 750 to 760 in scripts/rustSizeCeilings.json; ceilings are never raised.',
            ]);
        }
    );

    it(
        'enforces initial seed paths existed at base when scripts/rustSizeCeilings.json is absent at base',
        { timeout: 4 * CHILD_TIMEOUT_MS + 10_000 },
        () => {
            const fixture = createRepoFixture();
            fixture.git('init', '-q');
            fixture.write('crates/existing/src/lib.rs', 'fn e() {}\n'.repeat(650));
            const base = fixture.commit('base without ledger');

            fixture.writeCeilings({ 'crates/existing/src/lib.rs': 700 });
            expect(rustSizeBaselineFindings(fixture.root, base)).toEqual([]);

            fixture.write('crates/brand_new/src/lib.rs', 'fn n() {}\n'.repeat(650));
            fixture.writeCeilings({ 'crates/brand_new/src/lib.rs': 700, 'crates/existing/src/lib.rs': 700 });
            expect(rustSizeBaselineFindings(fixture.root, base)).toEqual([
                'crates/brand_new/src/lib.rs: cannot seed a Rust size ceiling for a path absent at the merge base.',
            ]);
        }
    );

    it('exits 0 on clean repo and exits 1 with findings via CLI', { timeout: 6 * CHILD_TIMEOUT_MS + 10_000 }, () => {
        const fixture = createRepoFixture();
        fixture.git('init', '-q');
        fixture.write('crates/a/src/lib.rs', 'fn a() {}\n'.repeat(650));
        fixture.writeCeilings({ 'crates/a/src/lib.rs': 700 });
        const base = fixture.commit('base');

        const pass = spawnSync(process.execPath, [cliEntry, '--base', base], {
            cwd: fixture.root,
            encoding: 'utf8',
            timeout: CHILD_TIMEOUT_MS,
        });
        expect(pass.error).toBeUndefined();
        expect(pass.status, pass.stderr).toBe(0);
        expect(pass.stdout).toContain('Rust production files are within their size ceilings.');

        fixture.write('crates/a/src/lib.rs', 'fn a() {}\n'.repeat(701));
        const fail = spawnSync(process.execPath, [cliEntry, '--base', base], {
            cwd: fixture.root,
            encoding: 'utf8',
            timeout: CHILD_TIMEOUT_MS,
        });
        expect(fail.error).toBeUndefined();
        expect(fail.status).toBe(1);
        expect(fail.stderr).toContain('crates/a/src/lib.rs: 701 production lines exceeds its ceiling of 700 by 1');
    });
});
