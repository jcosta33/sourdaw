import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { countJavaScriptSourceLines, evaluateFileGrowth, productionFileLimits } from '../fileSizeRatchet';
import { GENERATED_SIZE_EXEMPTIONS } from '../lintSizeCeilings';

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
            'prSizeMeasurement.ts',
            'strictJson.ts',
            'wasm-artifacts.ts',
            'wasmToolchainPins.ts',
            'workspaceManifestFingerprint.ts',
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
            write('src/Reduced.tsx', 'export {};\n'.repeat(401));
            commit('base');
            const base = git('rev-parse', 'HEAD').trim();
            git('update-ref', 'refs/remotes/origin/main', 'HEAD');
            write('src/Added.ts', 'export {};\n'.repeat(301));
            write('src/Reduced.tsx', 'export {};\n'.repeat(375));
            write('src/React.tsx', 'export {};\n'.repeat(351));
            write('src/Upper.TS', 'export {};\n'.repeat(301));
            write('scripts/Task.ts', 'export {};\n'.repeat(401));
            write('scripts/task.sh', '#!/bin/sh\necho hello\n');
            write('src/__tests__/ignored.ts', 'export {};\n'.repeat(401));
            commit('warning');

            const excludePaths = [...scriptNames.map((name) => `/scripts/${name}`), '/node_modules'];
            write('.git/info/exclude', `${excludePaths.join('\n')}\n`);
            for (const name of scriptNames) {
                copyFileSync(resolve(import.meta.dirname, '..', name), join(dir, 'scripts', name));
            }
            symlinkSync(resolve(import.meta.dirname, '../../node_modules'), join(dir, 'node_modules'), 'junction');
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
            expect(unavailable.stderr).toContain('Production file size advisory unavailable:');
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
