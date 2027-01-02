import {
    appendFileSync,
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { checkTrustedSnapshotClosures, findComputedDynamicSpecifiers } from '../checkTrustedSnapshotClosure.ts';
import { TRUSTED_COMMAND_CLOSURES_PATH, trustedDependencyGraphs } from '../trusted-github/command-closures.ts';
import { bareModuleSpecifiers, snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function withTrustedClosuresFixture(fn: (tempRoot: string) => void): void {
    const tempRoot = mkdtempSync(join(tmpdir(), 'sourdaw-trusted-closure-'));
    try {
        const uniqueFiles = new Set<string>();
        for (const files of Object.values(trustedDependencyGraphs)) {
            for (const file of files) {
                uniqueFiles.add(file);
            }
        }
        for (const relativePath of uniqueFiles) {
            const targetPath = join(tempRoot, relativePath);
            mkdirSync(dirname(targetPath), { recursive: true });
            copyFileSync(join(repositoryRoot, relativePath), targetPath);
        }
        fn(tempRoot);
    } finally {
        rmSync(tempRoot, { recursive: true, force: true });
    }
}

function writeFixtureFile(tempRoot: string, relativePath: string, content: string): void {
    const targetPath = join(tempRoot, relativePath);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, 'utf8');
}

function expectClosureFailure(tempRoot: string): string {
    let thrown: unknown;
    try {
        checkTrustedSnapshotClosures(tempRoot);
    } catch (error: unknown) {
        thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    return thrown instanceof Error ? thrown.message : String(thrown);
}

describe('snapshotImportSpecifiers', () => {
    it('ignores from, import, and dynamic-import shapes inside comments', () => {
        const source = `
            // we used to read it from 'yaml'
            /* also import 'yaml' and import('yaml') once */
            export const ok = 1;
        `;

        expect(snapshotImportSpecifiers(source)).toEqual([]);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('ignores import-shaped prose inside a string literal', () => {
        const source = `
            const note = "import 'yaml' first";
            export const ok = 1;
        `;

        expect(snapshotImportSpecifiers(source)).toEqual([]);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('collects real from, side-effect, and dynamic import specifiers', () => {
        const source = `
            import { parse } from 'yaml';
            import 'yaml';
            const load = await import('yaml');
        `;

        expect(snapshotImportSpecifiers(source)).toEqual(['yaml']);
        expect(bareModuleSpecifiers(source)).toEqual(['yaml']);
    });

    it('ignores import-shaped prose inside a template literal', () => {
        const source = `
            const note = \`from 'yaml' and import 'yaml' and import('yaml')\`;
            export const ok = 1;
        `;

        expect(snapshotImportSpecifiers(source)).toEqual([]);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('collects dynamic imports inside template interpolations', () => {
        const source = "const x = `h ${await import('yaml')}`;";

        expect(snapshotImportSpecifiers(source)).toEqual(['yaml']);
        expect(bareModuleSpecifiers(source)).toEqual(['yaml']);
    });

    it('bounds the walk on a division after a parenthesized member expression inside a template', () => {
        // #4934: the regex-prefix question re-entered itself through this shape, one frame per round,
        // until the scan threw RangeError. Each of the four expressions names one part of the shape.
        expect(snapshotImportSpecifiers('const x = `${(a.b / 1000).toFixed(1)}`;')).toEqual([]);
        expect(snapshotImportSpecifiers('const x = `${(a / 1000).toFixed(1)}`;')).toEqual([]);
        expect(snapshotImportSpecifiers('const x = (a.b / 1000).toFixed(1);')).toEqual([]);
        expect(snapshotImportSpecifiers('const x = `${a.b / 1000}`;')).toEqual([]);
    });

    it('keeps scanning past that shape instead of stopping at the bounded walk', () => {
        // The bound answers the re-entrant question with a division, which keeps the walk moving. A
        // reading that consumed the region as a regex would hide both of these loads (#4934).
        expect(snapshotImportSpecifiers("const x = `${(a.b / 1000).toFixed(1)}`;\nimport 'yaml';")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("const x = `${(a.b / 1000).toFixed(1)}${await import('yaml')}`;")).toEqual([
            'yaml',
        ]);
    });

    it('ends // comments at CR so a following import is still collected', () => {
        const source = "// comment\rimport fs from 'fs';\n";

        expect(snapshotImportSpecifiers(source)).toEqual(['fs']);
        expect(bareModuleSpecifiers(source)).toEqual(['fs']);
    });

    it('ends // comments at LS or PS so a following import is still collected', () => {
        expect(snapshotImportSpecifiers("// comment\u2028import fs from 'fs';\n")).toEqual(['fs']);
        expect(snapshotImportSpecifiers("// comment\u2029import fs from 'fs';\n")).toEqual(['fs']);
        expect(bareModuleSpecifiers("// comment\u2028import fs from 'fs';\n")).toEqual(['fs']);
        expect(bareModuleSpecifiers("// comment\u2029import fs from 'fs';\n")).toEqual(['fs']);
    });

    it('collects imports separated by LS or PS whitespace', () => {
        expect(snapshotImportSpecifiers("import\u2028'yaml'")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("from\u2029'yaml'")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import\u2028('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import\u2028'yaml'")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("from\u2029'yaml'")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import\u2028('yaml')")).toEqual(['yaml']);
    });

    it('collects static template literal dynamic import specifiers', () => {
        expect(snapshotImportSpecifiers('await import(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('await import(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('await import(`yaml${x}`)')).toEqual([]);
        expect(bareModuleSpecifiers('await import(`yaml${x}`)')).toEqual([]);
    });

    it('unwraps grouping parentheses around dynamic import specifiers', () => {
        expect(snapshotImportSpecifiers("await import(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("await import( ('yaml') )")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("await import(/*c*/('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('await import((`yaml`))')).toEqual(['yaml']);
        expect(bareModuleSpecifiers("await import(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('await import((`yaml${x}`))')).toEqual([]);
        expect(bareModuleSpecifiers('await import((`yaml${x}`))')).toEqual([]);
    });

    it('does not collect method-call import() after . or ?.', () => {
        expect(snapshotImportSpecifiers("registry.import('yaml');")).toEqual([]);
        expect(snapshotImportSpecifiers("registry?.import('yaml');")).toEqual([]);
        expect(bareModuleSpecifiers("registry.import('yaml');")).toEqual([]);
        expect(snapshotImportSpecifiers("await import('yaml');")).toEqual(['yaml']);
    });

    it('does not treat relative or node: specifiers as bare', () => {
        const source = `
            import { join } from 'node:path';
            import { helper } from './foo.ts';
        `;

        expect(snapshotImportSpecifiers(source).sort()).toEqual(['./foo.ts', 'node:path']);
        expect(bareModuleSpecifiers(source)).toEqual([]);
    });

    it('collects import.meta.resolve specifiers across quotes, grouping parens, and await', () => {
        expect(snapshotImportSpecifiers("import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('import.meta.resolve("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('import.meta.resolve("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('import.meta.resolve(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('import.meta.resolve(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("await import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("await import.meta.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import.meta.resolve(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import.meta.resolve(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import.meta.resolve( ('yaml') )")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import.meta.resolve( ('yaml') )")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("import?.meta?.resolve?.('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("import?.meta?.resolve?.('yaml')")).toEqual(['yaml']);
    });

    it('ignores dynamic expressions in import.meta.resolve', () => {
        expect(snapshotImportSpecifiers('import.meta.resolve(`yaml${x}`)')).toEqual([]);
        expect(bareModuleSpecifiers('import.meta.resolve(`yaml${x}`)')).toEqual([]);
    });

    it('ignores method-call import.meta.resolve after property access', () => {
        expect(snapshotImportSpecifiers("obj.import.meta.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.import.meta.resolve('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.import.meta.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.import.meta.resolve('yaml')")).toEqual([]);
    });

    it('collects require and require.resolve specifiers across quotes, grouping parens, and optional chaining', () => {
        expect(snapshotImportSpecifiers("require('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require( ('yaml') )")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require( ('yaml') )")).toEqual(['yaml']);

        expect(snapshotImportSpecifiers("require.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require.resolve("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require.resolve("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('require.resolve(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('require.resolve(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require.resolve(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require.resolve(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require?.resolve('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require?.resolve('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("require?.resolve?.('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("require?.resolve?.('yaml')")).toEqual(['yaml']);
    });

    it('ignores method-call require after property access', () => {
        expect(snapshotImportSpecifiers("obj.require('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.require('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.require('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.require('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj.require.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.require.resolve('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.require?.resolve('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.require?.resolve('yaml')")).toEqual([]);
    });

    it('collects a require load hidden by a dot-ending line comment', () => {
        expect(snapshotImportSpecifiers("// Fall back to the plugin entry.\nrequire('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("// Fall back to the plugin entry.\nrequire('yaml')")).toEqual(['yaml']);
    });

    it('collects a require load spread into an array', () => {
        expect(snapshotImportSpecifiers("[...require('yaml')]")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("[...require('yaml')]")).toEqual(['yaml']);
    });

    it('collects createRequire chained calls across quotes, grouping parens, and optional chaining', () => {
        expect(snapshotImportSpecifiers("createRequire(import.meta.url)('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("createRequire(import.meta.url)('yaml')")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('createRequire(import.meta.url)("yaml")')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('createRequire(import.meta.url)("yaml")')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers('createRequire(import.meta.url)(`yaml`)')).toEqual(['yaml']);
        expect(bareModuleSpecifiers('createRequire(import.meta.url)(`yaml`)')).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("createRequire(import.meta.url)(('yaml'))")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("createRequire(import.meta.url)(('yaml'))")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("createRequire(import.meta.url)?.('yaml')")).toEqual(['yaml']);
        expect(bareModuleSpecifiers("createRequire(import.meta.url)?.('yaml')")).toEqual(['yaml']);
    });

    it('ignores dynamic expressions in createRequire chained calls', () => {
        expect(snapshotImportSpecifiers('createRequire(import.meta.url)(`yaml${x}`)')).toEqual([]);
        expect(bareModuleSpecifiers('createRequire(import.meta.url)(`yaml${x}`)')).toEqual([]);
    });

    it('handles regex literals and nested template literals without hiding or fabricating imports', () => {
        expect(snapshotImportSpecifiers(`/from 'yaml'/`)).toEqual([]);
        expect(snapshotImportSpecifiers("const x = /a/*/b/;\nimport { parse } from 'yaml';")).toEqual(['yaml']);
        expect(snapshotImportSpecifiers("const x = /\"'/;\nimport 'evil-pkg';")).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers("const x = /`/;\nimport 'evil-pkg';")).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers("const x = /\\/\\//;\nimport 'evil-pkg';")).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('if (ok) /don\'t/.test(l);\nimport "evil-pkg";')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(/)/)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(`${`a)b`}`)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(`${typeof /\'/}`)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(
            snapshotImportSpecifiers('createRequire(`${(() => { if (ok) /\'/.test(x); })()}`)("evil-pkg");')
        ).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire(a.return / b)("evil-pkg");')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('createRequire((() => { if (ok) /\'/.test(x); })())("evil-pkg");')).toEqual([
            'evil-pkg',
        ]);
        expect(snapshotImportSpecifiers('export default /\'/;\nimport "evil-pkg";')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('const x = a / /\'/;\nimport "evil-pkg";')).toEqual(['evil-pkg']);
        expect(snapshotImportSpecifiers('if (ok) { foo(); }\n/\'/.test(l);\nimport "evil-pkg";')).toEqual(['evil-pkg']);
    });

    it('ignores method-call createRequire after property access', () => {
        expect(snapshotImportSpecifiers("obj.createRequire(import.meta.url)('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj.createRequire(import.meta.url)('yaml')")).toEqual([]);
        expect(snapshotImportSpecifiers("obj?.createRequire(import.meta.url)('yaml')")).toEqual([]);
        expect(bareModuleSpecifiers("obj?.createRequire(import.meta.url)('yaml')")).toEqual([]);
    });
});

describe('checkTrustedSnapshotClosure', () => {
    it('passes on every real TrustedGithubWriteCommand closure and BOOTSTRAP_PATH', () => {
        expect(() => checkTrustedSnapshotClosures(repositoryRoot)).not.toThrow();
    });

    it('fails closed without mutating command-closures.json when a trusted command reaches an unlisted script (#10607)', () => {
        withTrustedClosuresFixture((tempRoot) => {
            writeFixtureFile(tempRoot, 'scripts/unlistedAdvisory.ts', 'export const advisory = 1;\n');
            appendFileSync(
                join(tempRoot, 'scripts/publish-lane/ports.ts'),
                "\nimport '../unlistedAdvisory.ts';\n",
                'utf8'
            );
            const manifestPath = join(tempRoot, TRUSTED_COMMAND_CLOSURES_PATH);
            const manifestBefore = readFileSync(manifestPath, 'utf8');

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('lane:publish');
            expect(message).toContain('lane:sync-parent');
            expect(message).toContain('scripts/unlistedAdvisory.ts');
            expect(message).toContain('scripts/trusted-github/command-closures.json');
            expect(readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
        });
    });

    it('fails closed when a trusted command imports a file outside scripts/', () => {
        withTrustedClosuresFixture((tempRoot) => {
            writeFixtureFile(tempRoot, 'src/outsideScripts.ts', 'export const outside = 1;\n');
            appendFileSync(
                join(tempRoot, 'scripts/publish-lane/ports.ts'),
                "\nimport '../../src/outsideScripts.ts';\n",
                'utf8'
            );

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('lane:publish');
            expect(message).toContain('src/outsideScripts.ts');
        });
    });

    it('fails closed when a trusted command dynamically imports an unlisted local file', () => {
        withTrustedClosuresFixture((tempRoot) => {
            writeFixtureFile(tempRoot, 'scripts/lazyHelper.ts', 'export const lazy = 1;\n');
            appendFileSync(
                join(tempRoot, 'scripts/publish-lane/ports.ts'),
                "\nexport const loadLazy = () => import('../lazyHelper.ts');\n",
                'utf8'
            );

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('lane:publish');
            expect(message).toContain('scripts/lazyHelper.ts');
        });
    });

    it('fails closed when a trusted command imports a missing local target', () => {
        withTrustedClosuresFixture((tempRoot) => {
            appendFileSync(
                join(tempRoot, 'scripts/publish-lane/ports.ts'),
                "\nimport '../doesNotExist.ts';\n",
                'utf8'
            );

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('lane:publish');
            expect(message).toContain('scripts/doesNotExist.ts');
        });
    });

    it('fails closed when command-closures.json declares a stale unreached file', () => {
        withTrustedClosuresFixture((tempRoot) => {
            writeFixtureFile(tempRoot, 'scripts/staleDeclared.ts', 'export const stale = 1;\n');
            const manifestPath = join(tempRoot, TRUSTED_COMMAND_CLOSURES_PATH);
            const rawManifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
            if (typeof rawManifest !== 'object' || rawManifest === null || Array.isArray(rawManifest)) {
                throw new TypeError('Expected command-closures.json to be a JSON object');
            }
            const commands: unknown = Reflect.get(rawManifest, 'commands');
            if (typeof commands !== 'object' || commands === null || Array.isArray(commands)) {
                throw new TypeError('Expected command-closures.json commands to be an object');
            }
            const publishCommand: unknown = Reflect.get(commands, 'lane:publish');
            if (typeof publishCommand !== 'object' || publishCommand === null || Array.isArray(publishCommand)) {
                throw new TypeError('Expected lane:publish command entry to be an object');
            }
            const files: unknown = Reflect.get(publishCommand, 'files');
            if (!Array.isArray(files)) {
                throw new TypeError('Expected lane:publish files to be an array');
            }
            files.push('scripts/staleDeclared.ts');
            writeFileSync(manifestPath, `${JSON.stringify(rawManifest, null, 4)}\n`, 'utf8');

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('lane:publish');
            expect(message).toContain('scripts/staleDeclared.ts');
        });
    });

    it('fails closed when a trusted command file imports a bare package specifier', () => {
        withTrustedClosuresFixture((tempRoot) => {
            appendFileSync(join(tempRoot, 'scripts/publish-lane/ports.ts'), "\nimport 'yaml';\n", 'utf8');

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('scripts/publish-lane/ports.ts');
            expect(message).toContain('yaml');
        });
    });

    it('fails closed when launcher.runtimeFiles omits a local file imported by runtime.ts', () => {
        withTrustedClosuresFixture((tempRoot) => {
            writeFixtureFile(tempRoot, 'scripts/runtimeHelper.ts', 'export const helper = 1;\n');
            appendFileSync(
                join(tempRoot, 'scripts/trusted-github/runtime.ts'),
                "\nimport '../runtimeHelper.ts';\n",
                'utf8'
            );

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('launcher');
            expect(message).toContain('scripts/runtimeHelper.ts');
            expect(message).toContain('launcher.runtimeFiles');
        });
    });

    it('fails closed when a trusted closure file is a symlink', () => {
        withTrustedClosuresFixture((tempRoot) => {
            const portsPath = join(tempRoot, 'scripts/publish-lane/ports.ts');
            const targetPath = join(tempRoot, 'scripts/publish-lane/portsTarget.ts');
            copyFileSync(portsPath, targetPath);
            unlinkSync(portsPath);
            symlinkSync(targetPath, portsPath);

            const message = expectClosureFailure(tempRoot);
            expect(message).toContain('scripts/publish-lane/ports.ts');
        });
    });

    it.each([
        { label: 'computed import(x)', source: 'await import(x);', expected: ['import(...)'] },
        { label: 'template interpolation import', source: 'await import(`./${x}.ts`);', expected: ['import(...)'] },
        { label: 'concatenation import', source: "await import('./a' + x);", expected: ['import(...)'] },
        { label: 'computed require(x)', source: 'require(x);', expected: ['require(...)'] },
        { label: 'computed require.resolve(x)', source: 'require.resolve(x);', expected: ['require(...)'] },
        {
            label: 'direct createRequire(import.meta.url)(x)',
            source: 'createRequire(import.meta.url)(x);',
            expected: ['createRequire(...)(...)'],
        },
        { label: 'comma-wrapped (0, require)(x)', source: '(0, require)(x);', expected: ['require(...)'] },
        { label: 'double-parenthesized ((require))(x)', source: '((require))(x);', expected: ['require(...)'] },
        {
            label: 'aliased require',
            source: 'const load = require; load(x);',
            expected: ['require(...)'],
        },
        {
            label: 'bound createRequire result',
            source: 'const load = createRequire(import.meta.url); load(x);',
            expected: ['require(...)'],
        },
        {
            label: 'aliased createRequire import',
            source: "import { createRequire as makeReq } from 'node:module'; makeReq(import.meta.url)(x);",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'namespace createRequire import',
            source: "import * as mod from 'node:module'; mod.createRequire(import.meta.url)(x);",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'bound require.resolve',
            source: 'const r = require.resolve; r(x);',
            expected: ['require(...)'],
        },
        {
            label: 'bound require.bind(null)',
            source: 'const b = require.bind(null); b(x);',
            expected: ['require(...)'],
        },
        { label: 'angle-bracket type assertion', source: 'require(<string>x);', expected: ['require(...)'] },
        { label: 'non-null assertion', source: 'require(x!);', expected: ['require(...)'] },
        {
            label: 'object destructuring default',
            source: 'const { a = require(x) } = obj;',
            expected: ['require(...)'],
        },
        {
            label: 'array destructuring default',
            source: 'const [a = require(x)] = arr;',
            expected: ['require(...)'],
        },
        {
            label: 'catch destructuring default',
            source: 'try {} catch ({ a = require(x) }) {}',
            expected: ['require(...)'],
        },
        {
            label: 'for-of destructuring default',
            source: 'for (const { a = require(x) } of arr) {}',
            expected: ['require(...)'],
        },
        {
            label: 'computed destructuring property name',
            source: 'const { [require(x)]: a } = obj;',
            expected: ['require(...)'],
        },
        {
            label: 'class extends heritage expression',
            source: 'class C extends require(x) {}',
            expected: ['require(...)'],
        },
        {
            label: 'hoisted aliased createRequire import',
            source: "function f() { return make(import.meta.url)(x); }\nimport { createRequire as make } from 'node:module';",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'hoisted namespace createRequire import',
            source: "function f() { return m.createRequire(import.meta.url)(x); }\nimport * as m from 'node:module';",
            expected: ['createRequire(...)(...)'],
        },
        {
            label: 'angle-bracket assertion on string literal',
            source: "await import(<string>'evil-pkg');",
            expected: ['import(...)'],
        },
        {
            label: 'non-null assertion on string literal',
            source: "require('evil-pkg'!);",
            expected: ['require(...)'],
        },
    ])('detects $label', ({ source, expected }) => {
        expect(findComputedDynamicSpecifiers(source)).toEqual(expected);
    });

    it.each([
        { label: 'class method named require', source: 'class C { require(s: string) {} }' },
        { label: 'interface member named require', source: 'interface L { require(s: string): unknown }' },
        { label: 'type literal member named require', source: 'type L = { require(s: string): unknown }' },
        { label: 'function declaration named require', source: 'function require(s: string) {}' },
        { label: 'arbitrary object require method', source: 'obj.require(x);' },
        { label: 'regex literal with apostrophe', source: "if (ok) /don't/.test(line);" },
        { label: 'regex literal containing require(x)', source: 'const re = /require(x)/;' },
        { label: 'type declaration', source: 'type T = typeof import("./foo.ts");' },
        { label: 'comments and strings', source: "// require(x)\nconst s = 'import(x)';" },
        { label: 'static string literal import', source: "await import('./foo.ts');" },
        { label: 'static template literal import', source: 'await import(`./foo.ts`);' },
        { label: 'static literal with as', source: "await import('./foo.ts' as string);" },
        { label: 'static literal with satisfies', source: "await import('./foo.ts' satisfies string);" },
        { label: 'static literal in parens', source: "await import(('./foo.ts'));" },
        {
            label: 'static literal with options arg',
            source: "await import('./foo.json', { with: { type: 'json' } });",
        },
    ])('does not false-positive on $label', ({ source }) => {
        expect(findComputedDynamicSpecifiers(source)).toEqual([]);
    });
});
