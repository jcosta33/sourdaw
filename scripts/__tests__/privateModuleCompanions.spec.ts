import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { cruise, type IForbiddenRuleType } from 'dependency-cruiser';
import { expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const config: { forbidden: IForbiddenRuleType[] } = require('../../.dependency-cruiser.cjs');

it('keeps companion type edges private while admitting same-module consumers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'private-companions-'));
    const files: Record<string, string> = {
        'src/modules/A/useCases/shape.ts': 'export type Shape = { id: string };',
        'src/modules/A/useCases/run.ts':
            "import type { Shape } from './shape'; export function run(value: Shape) { return value; }",
        'src/modules/A/useCases/index.ts': "export type { Shape } from './shape';",
        'src/modules/A/repositories/shape.ts': 'export type Shape = { id: string };',
        'src/modules/A/repositories/read.ts':
            "import type { Shape } from './shape'; export function read(value: Shape) { return value; }",
        'src/modules/B/useCases/run.ts':
            "import type { Shape } from '../../A/useCases/shape'; export function run(value: Shape) { return value; }",
    };
    try {
        for (const [path, source] of Object.entries(files)) {
            mkdirSync(join(root, dirname(path)), { recursive: true });
            writeFileSync(join(root, path), source);
        }
        const names = ['cross-module-index-only', 'no-usecase-type-exports-on-index'];
        const forbidden = config.forbidden.filter((rule) => names.includes(rule.name ?? ''));
        expect(forbidden).toHaveLength(2);
        expect(forbidden.every((rule) => rule.severity === 'error')).toBe(true);
        const result = await cruise(['src'], {
            baseDir: root,
            outputType: 'json',
            validate: true,
            ruleSet: { forbidden },
            tsPreCompilationDeps: 'specify',
        });
        if (typeof result.output !== 'string') {
            throw new TypeError('Expected JSON');
        }
        const parsed: {
            modules: { source: string; dependencies: { resolved: string; dependencyTypes: string[] }[] }[];
            summary: { violations: { rule: { name: string }; from: string; to: string }[] };
        } = JSON.parse(result.output);
        for (const [source, target] of [
            ['src/modules/A/useCases/run.ts', 'src/modules/A/useCases/shape.ts'],
            ['src/modules/A/repositories/read.ts', 'src/modules/A/repositories/shape.ts'],
        ]) {
            const edge = parsed.modules
                .find((module) => module.source === source)
                ?.dependencies.find((dependency) => dependency.resolved === target);
            expect(edge?.dependencyTypes).toContain('type-only');
        }
        expect(parsed.summary.violations.map((v) => `${v.rule.name}: ${v.from} -> ${v.to}`).sort()).toEqual([
            'cross-module-index-only: src/modules/B/useCases/run.ts -> src/modules/A/useCases/shape.ts',
            'no-usecase-type-exports-on-index: src/modules/A/useCases/index.ts -> src/modules/A/useCases/shape.ts',
        ]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
