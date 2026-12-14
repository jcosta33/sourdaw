import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { cruise, type IForbiddenRuleType, type IRegularForbiddenRuleType } from 'dependency-cruiser';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type CruiserConfig = { forbidden: IForbiddenRuleType[] };

const require = createRequire(import.meta.url);
const mainConfig: CruiserConfig = require('../../.dependency-cruiser.cjs');
const typeConfig: CruiserConfig = require('../boundaries/dependency-cruiser.types.cjs');

const RULE_NAME = 'production-code-no-composition-root';

// The fixture resolves `#/*` the way the repository's tsconfig does, so the
// issue's edge is cruised in the alias form production code writes. The same
// store's import of src/utils, the router root's import of src/app and the
// composition root's imports of its own files are legal edges the rule must
// leave alone.
const FIXTURE_FILES: Record<string, string> = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['./src/*'] } } }),
    'src/app/registerLiveMidiInputPorts.ts': 'export function registerLiveMidiInputPorts(): void {}\n',
    'src/app/appTypes.ts': 'export type AppShape = { ready: boolean };\n',
    'src/app/__tests__/fillTransportPorts.ts': 'export function fillTransportPorts(): void {}\n',
    'src/app/bootstrap.ts':
        "import { captureGestureBeat } from '../modules/Transport/stores/captureGestureBeat';\nimport { registerLiveMidiInputPorts } from './registerLiveMidiInputPorts';\nvoid [captureGestureBeat, registerLiveMidiInputPorts];\n",
    'src/modules/Transport/stores/captureGestureBeat.ts':
        "import { registerLiveMidiInputPorts } from '#/app/registerLiveMidiInputPorts';\nimport { clock } from '#/utils/clock';\nexport const captureGestureBeat = [registerLiveMidiInputPorts, clock];\n",
    'src/components/SharedControl.ts':
        "import { registerLiveMidiInputPorts } from '../app/registerLiveMidiInputPorts';\nexport const control = registerLiveMidiInputPorts;\n",
    'src/infra/store.ts':
        "import { registerLiveMidiInputPorts } from '../app/registerLiveMidiInputPorts';\nexport const store = registerLiveMidiInputPorts;\n",
    'src/utils/clock.ts':
        "import { registerLiveMidiInputPorts } from '../app/registerLiveMidiInputPorts';\nexport const clock = registerLiveMidiInputPorts;\n",
    'src/routes/root.ts':
        "import { registerLiveMidiInputPorts } from '#/app/registerLiveMidiInputPorts';\nexport const root = registerLiveMidiInputPorts;\n",
    'src/helpers/shape.ts':
        "import type { AppShape } from '../app/appTypes';\nexport function isReady(shape: AppShape): boolean {\n    return shape.ready;\n}\n",
    'src/modules/Transport/__tests__/transportFixture.ts':
        "import { fillTransportPorts } from '../../../app/__tests__/fillTransportPorts';\nexport const fixture = fillTransportPorts;\n",
    'src/modules/Transport/testing/transportHarness.ts':
        "import { fillTransportPorts } from '../../../app/__tests__/fillTransportPorts';\nexport const harness = fillTransportPorts;\n",
};

function findRule(config: CruiserConfig, name: string): IForbiddenRuleType {
    const rule = config.forbidden.find((candidate) => candidate.name === name);
    if (!rule) {
        throw new Error(`No dependency-cruiser rule named ${name}`);
    }
    return rule;
}

function isRegularRule(rule: IForbiddenRuleType): rule is IRegularForbiddenRuleType {
    return 'to' in rule && !('reachable' in rule.to);
}

function findRegularRule(config: CruiserConfig, name: string): IRegularForbiddenRuleType {
    const rule = findRule(config, name);
    if (!isRegularRule(rule)) {
        throw new Error(`Dependency-cruiser rule ${name} is not a regular from/to rule`);
    }
    return rule;
}

type Violation = { rule: { name: string }; from: string; to: string };

function parseViolations(output: unknown): Violation[] {
    if (typeof output !== 'string') {
        throw new TypeError('Expected dependency-cruiser JSON');
    }
    const result: { summary: { violations: Violation[] } } = JSON.parse(output);
    return result.summary.violations;
}

describe(RULE_NAME, () => {
    let fixtureRoot = '';

    beforeAll(() => {
        fixtureRoot = mkdtempSync(join(tmpdir(), 'composition-root-direction-'));
        for (const [path, source] of Object.entries(FIXTURE_FILES)) {
            mkdirSync(join(fixtureRoot, dirname(path)), { recursive: true });
            writeFileSync(join(fixtureRoot, path), source);
        }
    });

    afterAll(() => {
        rmSync(fixtureRoot, { recursive: true, force: true });
    });

    async function cruiseFixture(rules: IForbiddenRuleType[]): Promise<string[]> {
        const result = await cruise(['src'], {
            baseDir: fixtureRoot,
            outputType: 'json',
            validate: true,
            ruleSet: { forbidden: rules },
            tsPreCompilationDeps: 'specify',
            tsConfig: { fileName: join(fixtureRoot, 'tsconfig.json') },
        });
        return parseViolations(result.output)
            .map((violation) => `${violation.rule.name}: ${violation.from} -> ${violation.to}`)
            .sort();
    }

    it('is an error in the main cruise and has a type-only twin', () => {
        const rule = findRegularRule(mainConfig, RULE_NAME);
        const typeOnly = findRegularRule(typeConfig, `${RULE_NAME}-type-only`);
        expect(rule.severity).toBe('error');
        expect(typeOnly.severity).toBe('error');
        expect(typeOnly.to.dependencyTypes).toEqual(['type-only']);
        expect(typeOnly.to.path).toBe(rule.to.path);
    });

    it('rejects production module, shared UI and cross-cutting imports of src/app, and only those', async () => {
        await expect(cruiseFixture([findRule(mainConfig, RULE_NAME)])).resolves.toEqual([
            `${RULE_NAME}: src/components/SharedControl.ts -> src/app/registerLiveMidiInputPorts.ts`,
            `${RULE_NAME}: src/helpers/shape.ts -> src/app/appTypes.ts`,
            `${RULE_NAME}: src/infra/store.ts -> src/app/registerLiveMidiInputPorts.ts`,
            `${RULE_NAME}: src/modules/Transport/stores/captureGestureBeat.ts -> src/app/registerLiveMidiInputPorts.ts`,
            `${RULE_NAME}: src/utils/clock.ts -> src/app/registerLiveMidiInputPorts.ts`,
        ]);
    });

    it('rejects a type-only import of src/app on the types cruise', async () => {
        await expect(cruiseFixture([findRule(typeConfig, `${RULE_NAME}-type-only`)])).resolves.toEqual([
            `${RULE_NAME}-type-only: src/helpers/shape.ts -> src/app/appTypes.ts`,
        ]);
    });
});
