import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { parseForESLint as upstreamParseForESLint } from '@typescript-eslint/parser';
import { ESLint, Linter } from 'eslint';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type GetNodeChildren = (node: ts.Node, sourceFile: ts.SourceFile) => readonly ts.Node[] | undefined;

const RULE = '@eslint-react/no-leaked-conditional-rendering';

const listed = `export function add(left: number, right: number) {
    return left + right;
}
`;

const samples = {
    'control.ts': listed,
    'released.ts': listed,
    'widget.ts': `export type Factory = ReturnType<<T>(value: T) => number>;
declare function sealed(target: object): void;
/** A widget. @see Factory */
@sealed
export class Widget<TValue = string> {
    /** @type {number} */
    size = 1 << 2;
    describe(value: TValue) {
        return \`size \${this.size} of \${\`nested \${String(value)}\`}\`;
    }
}
`,
    'box.tsx': `/** A box. @param count how many */
export function Box<TItem extends object>({ count }: { count: number; items?: TItem[] }) {
    return (
        <div title={\`count \${count}\`}>
            some text {count && <span />} more text
        </div>
    );
}
`,
};

type ConfiguredParser = {
    parseForESLint: (code: string, options?: unknown) => ReturnType<typeof upstreamParseForESLint>;
};

function isConfiguredParser(value: unknown): value is ConfiguredParser {
    return (
        typeof value === 'object' &&
        value !== null &&
        'parseForESLint' in value &&
        typeof value.parseForESLint === 'function'
    );
}

function isGetNodeChildren(value: unknown): value is GetNodeChildren {
    return typeof value === 'function';
}

function cachedChildLists(sourceFile: ts.SourceFile) {
    const getNodeChildren: unknown = 'getNodeChildren' in ts ? ts.getNodeChildren : undefined;
    if (!isGetNodeChildren(getNodeChildren)) {
        throw new Error('TypeScript no longer exports getNodeChildren');
    }
    let cached = 0;
    const visit = (node: ts.Node) => {
        // Tokens never have a cached list; the getter answers them with an empty one.
        if (node.kind >= ts.SyntaxKind.FirstNode && getNodeChildren(node, sourceFile) !== undefined) {
            cached += 1;
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return cached;
}

describe('releasing TypeScript parser', () => {
    let directory: string;
    let program: ts.Program;
    // The config is the subject, so the parser is whatever it registers.
    let config: Awaited<ReturnType<ESLint['calculateConfigForFile']>>;

    beforeAll(async () => {
        directory = realpathSync(mkdtempSync(join(tmpdir(), 'releasing-parser-')));
        for (const [name, code] of Object.entries(samples)) {
            writeFileSync(join(directory, name), code);
        }
        program = ts.createProgram(
            Object.keys(samples).map((name) => join(directory, name)),
            {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.ESNext,
                moduleResolution: ts.ModuleResolutionKind.Bundler,
                jsx: ts.JsxEmit.Preserve,
                strict: true,
                skipLibCheck: true,
                types: [],
            }
        );
        config = await new ESLint().calculateConfigForFile(resolve('src/app/bootstrap.ts'));
    }, 60_000);

    afterAll(() => {
        rmSync(directory, { recursive: true, force: true });
    });

    function options(name: keyof typeof samples) {
        return {
            filePath: join(directory, name),
            programs: [program],
            tsconfigRootDir: directory,
            sourceType: 'module' as const,
            ecmaFeatures: { jsx: true },
        };
    }

    function sourceFile(name: keyof typeof samples) {
        const found = program.getSourceFile(join(directory, name));
        if (!found) {
            throw new Error(`the program holds no ${name}`);
        }
        return found;
    }

    function requireConfigured() {
        if (!config) {
            throw new Error('ESLint did not load the configuration');
        }
        const parser: unknown = config.languageOptions.parser;
        if (!isConfiguredParser(parser)) {
            throw new Error('ESLint configuration has no parser with parseForESLint');
        }
        return { config, parser };
    }

    function configuredParse(name: keyof typeof samples) {
        const { parser } = requireConfigured();
        return parser.parseForESLint(samples[name], options(name));
    }

    it('leaves no child list cached on a typed file, unlike the upstream parser', () => {
        upstreamParseForESLint(samples['control.ts'], options('control.ts'));

        expect(cachedChildLists(sourceFile('control.ts'))).toBeGreaterThan(0);
        expect(cachedChildLists(sourceFile('released.ts'))).toBe(0);

        configuredParse('released.ts');

        expect(cachedChildLists(sourceFile('released.ts'))).toBe(0);
    });

    it.each(['widget.ts', 'box.tsx'] as const)('parses %s as the upstream parser does, again after release', (name) => {
        const expected = upstreamParseForESLint(samples[name], options(name));
        configuredParse(name);
        const released = configuredParse(name);

        expect(expected.ast.comments.length).toBeGreaterThan(0);
        expect(released.ast).toEqual(expected.ast);
        expect(released.visitorKeys).toEqual(expected.visitorKeys);
    });

    it('keeps the second half of a `<<` that opens a type parameter list', () => {
        configuredParse('widget.ts');
        const { ast } = configuredParse('widget.ts');

        expect(ast.tokens.map((token: { value: string }) => token.value).join(' ')).toContain('ReturnType < < T >');
    });

    it('still lets a type-aware rule report', () => {
        const { config, parser } = requireConfigured();
        const reactPlugin = config.plugins['@eslint-react'];
        if (!reactPlugin) {
            throw new Error('ESLint configuration did not register @eslint-react');
        }
        const messages = new Linter({ cwd: directory }).verify(
            samples['box.tsx'],
            [
                {
                    files: ['**/*.tsx'],
                    languageOptions: { parser, parserOptions: options('box.tsx') },
                    plugins: { '@eslint-react': reactPlugin },
                    settings: config.settings,
                    rules: { [RULE]: 'error' },
                },
            ],
            { filename: join(directory, 'box.tsx') }
        );

        expect(messages.map((message) => message.ruleId)).toEqual([RULE]);
    });

    it('parses a file that has no program', () => {
        const { parser } = requireConfigured();
        const result = parser.parseForESLint('export const value: number = 1;\n', {
            sourceType: 'module',
        });

        expect(result.services.program).toBeNull();
        expect(result.ast.body).toHaveLength(1);
    });
});
