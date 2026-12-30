import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { countJavaScriptSourceLines, evaluateFileGrowth, productionFileLimits } from '../fileSizeRatchet';
import { GENERATED_SIZE_EXEMPTIONS } from '../lintSizeCeilings';
import { classifySizePath, measure } from '../prSizeMeasurement';
import { countRustSourceLines } from '../rustSourceLineCount';

describe('production line counting', () => {
    it('removes comment-only and blank lines while retaining code alongside comments', () => {
        const source = [
            '// only',
            'const first = 1; // inline',
            '/* opening',
            '   comment',
            '*/ const second = 2; /* another */',
            'const third = /* inline */ 3;',
            '   ',
        ].join('\n');
        expect(countJavaScriptSourceLines('example.ts', source)).toBe(3);
    });

    it('preserves strings, templates, regular expressions and JSX text containing comment markers', () => {
        const source = [
            'const url = "https://example.test";',
            'const pattern = /\\/\\//;',
            'const template = `/* text */`;',
            'const element = <div>/* visible */{/* hidden */}text</div>;',
        ].join('\n');
        expect(countJavaScriptSourceLines('example.tsx', source)).toBe(4);
    });

    it('names a quoted path when parsing fails', () => {
        expect(() => countJavaScriptSourceLines('src/odd"name.ts', 'const = ;')).toThrow(
            'Cannot parse source "src/odd\\"name.ts"'
        );
    });

    it('handles empty sources, line endings and unterminated final lines', () => {
        expect(countJavaScriptSourceLines('example.ts', '')).toBe(0);
        expect(countJavaScriptSourceLines('example.ts', '// comment\r\nconst a = 1;\r\n\r\nconst b = 2;')).toBe(2);
        expect(countJavaScriptSourceLines('example.ts', 'const a = 1;\n')).toBe(1);
    });

    it('recognizes Unicode line separators even inside comments', () => {
        const source = 'const a = 1;\u2028/* comment\u2029still comment */\u2028const b = 2;';
        expect(countJavaScriptSourceLines('example.ts', source)).toBe(2);
    });

    it('retains JSX expression delimiters outside comment spans', () => {
        const source = ['const element = <div>', '  {/* hidden', '      text */}', '  visible', '</div>;'].join('\n');
        expect(countJavaScriptSourceLines('example.tsx', source)).toBe(5);
    });
});

describe('Rust source line counting', () => {
    it('skips nested comments and retains code beside comments', () => {
        const source = [
            '\uFEFF//! module',
            '/* outer',
            '   /* nested */',
            '   still comment */ fn first() {} // trailing',
            '/* comment */ fn second() {} /* trailing */',
            '/// documentation',
            '',
        ].join('\r\n');
        expect(countRustSourceLines('example.rs', source)).toBe(2);
    });

    it('retains comment markers in strings and distinguishes characters from lifetimes', () => {
        const byte = "let byte = b'/';";
        const source = [
            `let url = "https://example.test"; ${byte}`,
            "let quote = '\"'; let slash = '/';",
            "fn borrow<'a>(value: &'a str) -> &'static str {",
            'let raw = r##"/* text */',
            '// still raw text',
            '"##; let bytes = br#"// bytes"#; let c = cr#"/* c */"#;',
            "let escaped = '\\''; let hex = '\\x2f'; let unicode = '\\u{2f}';",
            "let raw_lifetime: &'r#name str;",
            '}',
        ].join('\n');
        expect(countRustSourceLines('example.rs', source)).toBe(9);
    });

    it('retains raw lifetimes and complete character tokens', () => {
        const lifetime = "fn borrow<'r#type>(value: &'r#type str) {}";
        const characters = "let c = '/'; let b = b'/';";
        const source = [lifetime, characters].join('\n');
        expect(countRustSourceLines('lifetimes.rs', source)).toBe(2);
    });

    it('distinguishes raw identifiers adjacent to ordinary strings from raw strings', () => {
        const source = [
            'macro_rules! ignore { ($($t:tt)*) => {} }',
            'ignore!(r#r"abc\\"/*");',
            'ignore!(r#é"abc\\"//");',
            'let raw = r#"/* literal */"#;',
        ].join('\n');
        expect(countRustSourceLines('tokens.rs', source)).toBe(4);
    });

    const escape = String.fromCharCode(92);
    const incomplete = [
        '/* unclosed',
        'let s = "unclosed',
        'let s = r#"unclosed',
        "let c = b'a",
        "let c = b'//",
        "'",
        "let c = '/",
        "let c = '//",
        `let c = '${escape}`,
        `let c = b'${escape}`,
        `let c = '${escape}x';`,
        `let c = '${escape}u';`,
    ];
    it.each(incomplete)('reports incomplete lexical input %s', (source) => {
        const path = 'odd"file.rs';
        const message = `Cannot measure Rust source ${JSON.stringify(path)}`;
        expect(() => countRustSourceLines(path, source)).toThrow(message);
    });

    it('handles blank, CRLF and unterminated final lines', () => {
        expect(countRustSourceLines('empty.rs', '')).toBe(0);
        expect(countRustSourceLines('lines.rs', '// comment\r\nfn a() {}\r\n\r\nfn b() {}')).toBe(2);
    });
});

describe('test support classification', () => {
    const canonicalPaths = ['tests/production-e2e/productionFaustProbe.ts', 'crates/example/tests/integration.rs'];
    const supportPaths = ['src/modules/Command/testing/helper.ts', 'src/setupTests.ts', 'src/helpers/audio.mock.ts'];

    it.each(canonicalPaths)('classifies %s as test', (path) => {
        expect(classifySizePath(path)).toBe('test');
    });

    it.each(supportPaths)('keeps %s in the default production category', (path) => {
        expect(classifySizePath(path)).toBe('production');
    });

    it('keeps similarly named production sources separate', () => {
        expect(classifySizePath('src/modules/Command/testingTools.ts')).toBe('production');
    });
});

describe('file growth evaluation', () => {
    it.each([
        [101, undefined, 'over-limit'],
        [100, undefined, 'warn'],
        [80, undefined, 'pass'],
        [121, 120, 'over-limit'],
        [120, 120, 'warn'],
        [110, 120, 'warn'],
        [100, 120, 'warn'],
        [80, 120, 'pass'],
    ] as const)('classifies %i lines with previous %s as %s', (after, previous, expected) => {
        expect(evaluateFileGrowth(after, previous, { warning: 80, hard: 100 })).toBe(expected);
    });
});

describe('production file limits', () => {
    it.each([
        ['src/View.tsx', { warning: 250, hard: 350 }],
        ['scripts/View.jsx', { warning: 250, hard: 350 }],
        ['scripts/task.mjs', { warning: 400, hard: 600 }],
        ['scripts/task.cts', { warning: 400, hard: 600 }],
        ['src/logic.mts', { warning: 300, hard: 400 }],
        ['src/Upper.TS', { warning: 300, hard: 400 }],
        ['src/logic.js', undefined],
        ['scripts/task.py', undefined],
        ['src/example.ts.md', undefined],
    ])('selects limits for %s', (path, expected) => {
        expect(productionFileLimits(path)).toEqual(expected);
    });
});

describe('file growth advisory CLI', () => {
    it('reports committed growth on request while retaining the raw ceiling gate', { timeout: 430_000 }, () => {
        const dir = mkdtempSync(join(tmpdir(), 'file-size-ratchet-'));
        const scriptNames = [
            'checkSizeBaselineShrinks.ts',
            'lintSizeCeilings.ts',
            'lintQualityBudget.ts',
            'fileSizeRatchet.ts',
            'dependencyLicenseInputProjection.ts',
            'canonicalRecord.ts',
            'prContract.ts',
            'guardFailureReceipt.ts',
            'rustSourceLineCount.ts',
            'prSizeMeasurement.ts',
            'strictJson.ts',
            'wasm-artifacts.ts',
            'wasmToolchainPins.ts',
            'workspaceManifestFingerprint.ts',
            'github-app/authorization.ts',
            'github-app/child-env.ts',
            'github-app/child-processes.ts',
            'github-app/credentials-jwt.ts',
            'github-app/identity-permissions.ts',
            'github-app/request-retry-mint.ts',
            'github-app/trusted-source.ts',
            'githubAppIdentity.ts',
            'lintComplexityGrowth.ts',
            'lintNativeExceptionGrowth.ts',
            'pr-contract/adoption-operation.ts',
            'pr-contract/adoption-ownership.ts',
            'pr-contract/adoption-record.ts',
            'pr-contract/lane-contract.ts',
            'pr-contract/publish-body.ts',
            'pr-contract/pull-request-body.ts',
            'pr-contract/review-publication.ts',
            'pr-contract/shared.ts',
            'pr-contract/supersession.ts',
            'tokenBearingChildPlacement.ts',
            'uniqueKeyJson.ts',
        ];
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 10_000 });
        const identity = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];
        const write = (path: string, text: string) => {
            const destination = join(dir, path);
            mkdirSync(dirname(destination), { recursive: true });
            writeFileSync(destination, text);
        };
        const commit = (message: string) => {
            git('add', '-A');
            git(...identity, 'commit', '-qm', message);
        };
        const run = (...args: string[]) => {
            const result = spawnSync(process.execPath, ['scripts/checkSizeBaselineShrinks.ts', ...args], {
                cwd: dir,
                encoding: 'utf8',
                timeout: 10_000,
            });
            expect(result.error).toBeUndefined();
            return result;
        };

        try {
            git('init', '-q');
            for (const { path, generator } of GENERATED_SIZE_EXEMPTIONS) {
                write(path, `// Generated by ${generator}\n`);
                write(generator, '// generator\n');
            }
            const baseline = ['legacy.ts', ...GENERATED_SIZE_EXEMPTIONS.map(({ path }) => path)].sort();
            write(
                '.oxlint-plugins.json',
                JSON.stringify({
                    rules: {},
                    overrides: [
                        {
                            files: baseline,
                            rules: {
                                'max-lines': 'warn',
                                'max-lines-per-function': 'warn',
                                'max-depth': 'warn',
                                complexity: 'warn',
                            },
                        },
                    ],
                })
            );
            write('scripts/lintSizeCeilings.json', '{\n    "legacy.ts": 600\n}\n');
            write('legacy.ts', 'export {};\n'.repeat(600));
            write('oxlint-quality-baseline.json', '{}\n');
            write('Cargo.toml', '[workspace]\nmembers = ["crates/example"]\n');
            write('crates/example/Cargo.toml', '[package]\nname = "example"\n');
            write('crates/added/Cargo.toml', '[package]\nname = "added"\n');
            write('crates/added/src/lib.rs', 'fn item() {}\n'.repeat(650));
            write('src/Reduced.tsx', 'export {};\n'.repeat(401));
            write('tests/production-e2e/existing.ts', 'export {};\n'.repeat(750));
            write('crates/example/src/lib.rs', 'fn item() {}\n'.repeat(650));
            commit('base');
            const base = git('rev-parse', 'HEAD').trim();
            git('update-ref', 'refs/remotes/origin/main', 'HEAD');
            write('src/Added.ts', 'export {};\n'.repeat(301));
            write('src/Reduced.tsx', 'export {};\n'.repeat(375));
            write('src/React.tsx', 'export {};\n'.repeat(351));
            write('src/Upper.TS', 'export {};\n'.repeat(301));
            write('scripts/Task.ts', 'export {};\n'.repeat(401));
            write('scripts/task.sh', '#!/bin/sh\necho hello\n');
            write('src/modules/Command/testing/helper.ts', 'export {};\n'.repeat(501));
            write('src/__tests__/ignored.ts', 'export {};\n'.repeat(401));
            write('tests/production-e2e/new.ts', 'export {};\n'.repeat(701));
            write('tests/production-e2e/existing.ts', 'export {};\n'.repeat(740));
            write('crates/example/src/lib.rs', `${'fn item() {}\n'.repeat(650)}// changed comment\n`);
            write('crates/example/tests/new.rs', 'fn item() {}\n'.repeat(601));
            const members = [
                'crates/example',
                'crates/added',
                'crates/example/nested',
                'tools/processor',
                'tools/é space',
                '.',
                '../escape',
            ];
            write('Cargo.toml', `[workspace]\nmembers = ${JSON.stringify(members)}\n`);
            write('tools/é space/Cargo.toml', '[package]\nname = "unicode"\n');
            write('tools/é space/src/lib.rs', 'fn item() {}\n'.repeat(601));
            write('tools/processor/Cargo.toml', '[package]\nname = "processor"\n');
            write('tools/processor/src/lib.rs', 'fn item() {}\n'.repeat(601));
            write('crates/example/vendor/other/Cargo.toml', '[workspace]\n');
            write('crates/example/vendor/other/src/lib.rs', 'invalid standalone Rust /*');
            write('crates/example/nested/Cargo.toml', '[package]\nname = "nested"\n');
            write('crates/example/nested/src/lib.rs', 'fn item() {}\n'.repeat(601));
            write('crates/example-extra/Cargo.toml', '[workspace]\n');
            write('escape/Cargo.toml', '[workspace]\n');
            write('upstream/Cargo.toml', '[workspace]\n');
            write('src/root.rs', 'fn item() {}\n'.repeat(601));
            write('crates/example-extra/src/lib.rs', 'invalid unlisted Rust /*');
            write('escape/src/lib.rs', 'invalid unlisted Rust /*');
            write('upstream/proof.rs', 'not valid Rust /*');
            commit('warning');

            const excludePaths = [...scriptNames.map((name) => `/scripts/${name}`), '/node_modules'];
            write('.git/info/exclude', `${excludePaths.join('\n')}\n`);
            for (const name of scriptNames) {
                const destination = join(dir, 'scripts', name);
                mkdirSync(dirname(destination), { recursive: true });
                copyFileSync(resolve(import.meta.dirname, '..', name), destination);
            }
            symlinkSync(resolve(import.meta.dirname, '../../node_modules'), join(dir, 'node_modules'), 'junction');
            const candidateHead = git('rev-parse', 'HEAD').trim();
            const measurement = measure(base, candidateHead, dir);
            const supportRow = measurement.rows.find((row) => row.path === 'src/modules/Command/testing/helper.ts');
            expect(supportRow?.category).toBe('production');
            const ordinary = run();
            expect(ordinary.status).toBe(0);
            expect(ordinary.stdout).toBe('Size and lint quality baselines only shrink against the merge base.\n');
            const warning = run('--report-file-size-growth');
            expect(warning.status).toBe(0);
            const addedWarning = 'warning "src/Added.ts": 301 source lines; warning limit 300; previous absent';
            expect(warning.stdout).toContain(addedWarning);
            expect(warning.stdout).not.toContain('growth advice "src/Added.ts"');
            expect(warning.stdout).toContain('unmeasured "scripts/task.sh"');
            expect(warning.stdout).not.toContain('src/__tests__/ignored.ts');
            const supportWarning =
                'warning "src/modules/Command/testing/helper.ts": 501 source lines; warning limit 500; previous absent';
            expect(warning.stdout).toContain(supportWarning);
            const e2eAdvice =
                'growth advice "tests/production-e2e/new.ts": 701 source lines; size limit 700; previous absent';
            expect(warning.stdout).toContain(e2eAdvice);
            const e2eWarning =
                'warning "tests/production-e2e/existing.ts": 740 source lines; warning limit 500; previous 750';
            expect(warning.stdout).toContain(e2eWarning);
            const rustWarning =
                'warning "crates/example/src/lib.rs": 650 source lines; warning limit 400; previous 650';
            expect(warning.stdout).toContain(rustWarning);
            const rustTestAdvice =
                'growth advice "crates/example/tests/new.rs": 601 source lines; size limit 600; previous absent';
            expect(warning.stdout).toContain(rustTestAdvice);
            expect(warning.stdout).toContain('unmeasured "upstream/proof.rs": unsupported production source');
            expect(warning.stdout).toContain('unmeasured "escape/src/lib.rs": unsupported production source');
            const rootAdvice = 'growth advice "src/root.rs": 601 source lines; size limit 600; previous absent';
            expect(warning.stdout).toContain(rootAdvice);
            const unicodeAdvice =
                'growth advice "tools/é space/src/lib.rs": 601 source lines; size limit 600; previous absent';
            expect(warning.stdout).toContain(unicodeAdvice);
            const toolAdvice =
                'growth advice "tools/processor/src/lib.rs": 601 source lines; size limit 600; previous absent';
            expect(warning.stdout).toContain(toolAdvice);
            const standaloneWarning =
                'unmeasured "crates/example/vendor/other/src/lib.rs": unsupported production source';
            expect(warning.stdout).toContain(standaloneWarning);
            const nestedAdvice =
                'growth advice "crates/example/nested/src/lib.rs": 601 source lines; size limit 600; previous absent';
            expect(warning.stdout).toContain(nestedAdvice);
            const unlistedWarning = 'unmeasured "crates/example-extra/src/lib.rs": unsupported production source';
            expect(warning.stdout).toContain(unlistedWarning);
            const activatedAdvice =
                'growth advice "crates/added/src/lib.rs": 650 source lines; size limit 600; previous absent';
            expect(warning.stdout).toContain(activatedAdvice);
            const uppercaseWarning = 'warning "src/Upper.TS": 301 source lines; warning limit 300; previous absent';
            expect(warning.stdout).toContain(uppercaseWarning);
            const reactAdvice = 'growth advice "src/React.tsx": 351 source lines; size limit 350; previous absent';
            expect(warning.stdout).toContain(reactAdvice);
            const scriptWarning = 'warning "scripts/Task.ts": 401 source lines; warning limit 400; previous absent';
            expect(warning.stdout).toContain(scriptWarning);
            expect(warning.stdout).not.toContain('growth advice "src/Reduced.tsx"');

            write('src/Added.ts', 'export {};\n'.repeat(401));
            commit('candidate');
            const candidate = git('rev-parse', 'HEAD').trim();
            write('src/Added.ts', 'export {};\n');
            const report = run('--report-file-size-growth');
            expect(report.status).toBe(0);
            expect(report.stdout).toContain(candidate);
            const addedAdvice = 'growth advice "src/Added.ts": 401 source lines; size limit 400; previous absent';
            expect(report.stdout).toContain(addedAdvice);

            write('.git/shallow', `${base}\n`);
            const shallow = run('--report-file-size-growth');
            expect(shallow.status).toBe(0);
            expect(shallow.stderr).toContain('shallow ancestry cannot establish the advisory base');
            rmSync(join(dir, '.git/shallow'));

            const candidateTree = git('rev-parse', 'HEAD^{tree}').trim();
            const commitTree = (parent: string, message: string) =>
                git(...identity, 'commit-tree', candidateTree, '-p', parent, '-m', message).trim();
            const syntheticBase = commitTree(base, 'synthetic base');
            const replacement = commitTree(syntheticBase, 'replacement candidate');
            git('update-ref', 'refs/remotes/origin/main', syntheticBase);
            git('replace', candidate, replacement);
            const replaced = run('--report-file-size-growth');
            expect(replaced.status).toBe(0);
            expect(replaced.stdout).toContain(`base ${base}; candidate ${candidate}`);
            expect(replaced.stdout).toContain(addedAdvice);
            git('replace', '-d', candidate);
            git('update-ref', 'refs/remotes/origin/main', base);

            const left = commitTree(base, 'left sibling');
            const right = commitTree(base, 'right sibling');
            const mergeTree = (first: string, second: string, message: string) =>
                git(...identity, 'commit-tree', candidateTree, '-p', first, '-p', second, '-m', message).trim();
            const firstTip = mergeTree(left, right, 'first merge');
            const secondTip = mergeTree(right, left, 'second merge');
            git('update-ref', 'HEAD', firstTip);
            git('update-ref', 'refs/remotes/origin/main', secondTip);
            const ambiguous = run('--report-file-size-growth');
            expect(ambiguous.status).toBe(0);
            expect(ambiguous.stderr).toContain('expected exactly one complete advisory merge base');
            git('update-ref', 'HEAD', candidate);
            git('update-ref', 'refs/remotes/origin/main', base);

            git('update-ref', 'refs/remotes/origin/main', 'HEAD');
            write('src/Reduced.tsx', 'export {};\n'.repeat(376));
            commit('growth after reduction');
            const reductionGrowth = run('--report-file-size-growth');
            expect(reductionGrowth.status).toBe(0);
            const reductionAdvice = 'growth advice "src/Reduced.tsx": 376 source lines; size limit 350; previous 375';
            expect(reductionGrowth.stdout).toContain(reductionAdvice);

            write('src/Broken.ts', 'const = ;\n');
            commit('invalid source');
            const unavailable = run('--report-file-size-growth');
            expect(unavailable.status).toBe(0);
            expect(unavailable.stderr).toContain('File size advisory unavailable:');
            expect(unavailable.stderr).toContain('src/Broken.ts');

            write('legacy.ts', 'export {};\n'.repeat(601));
            const rawFailure = run('--report-file-size-growth');
            expect(rawFailure.status).toBe(1);
            expect(rawFailure.stderr).toContain('legacy.ts: 601 lines exceeds its ceiling of 600 by 1');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
