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

const RULE_NAME = 'ports-barrel-composition-root-only';

// Every layer the module rules keep away from useCases/ reaches Levain's port
// file directly, so dropping ports from any of those rules loses a row.
const PURE_LAYER_RULES: Record<string, string> = {
    'models/zoneShape.ts': 'models-are-pure',
    'events/zoneEvent.ts': 'events-are-pure',
    'services/zoneService.ts': 'services-must-stay-pure',
    'validators/zoneValidator.ts': 'validators-must-stay-pure',
    'transformers/zoneTransformer.ts': 'transformers-must-stay-pure',
    'repositories/zoneRepository.ts': 'repositories-no-business',
    'engine/zoneEngine.ts': 'engine-no-own-application-layers',
    'worklets/zoneWorklet.ts': 'worklets-no-module-runtime-imports',
    'workers/zoneWorker.ts': 'workers-no-module-runtime-imports',
    'presentations/components/ZoneBadge.ts': 'components-no-usecase-access',
};

function layerImportersOfLevainPort(): Record<string, string> {
    return Object.fromEntries(
        Object.keys(PURE_LAYER_RULES).map((layerFile) => {
            const portFile = `${'../'.repeat(layerFile.split('/').length - 1)}ports/configureLevainZoneTableBuilder`;
            return [
                `src/modules/Levain/${layerFile}`,
                `import { configuredLevainZoneTableBuilder } from '${portFile}';\nexport const layerReader = configuredLevainZoneTableBuilder;\n`,
            ];
        })
    );
}

// The fixture resolves `#/*` the way the repository's tsconfig does. The
// Arrangement use case is the issue's edge: a module refilling Levain's zone
// table builder through Levain's ports barrel. The composition root, test
// helpers, Levain's own read of its port file, and a foreign read of Levain's
// useCases barrel are legal edges the rule must leave alone. Project's ports
// barrel is a second target, so a rule that names one module fails here.
const FIXTURE_FILES: Record<string, string> = {
    'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '#/*': ['./src/*'] } } }),
    'src/modules/Levain/ports/configureLevainZoneTableBuilder.ts':
        'export type LevainZoneTableBuilder = () => Promise<void>;\nexport function configureLevainZoneTableBuilder(builder: LevainZoneTableBuilder): void {\n    void builder;\n}\nexport const configuredLevainZoneTableBuilder = { build: (): Promise<void> => Promise.resolve() };\n',
    'src/modules/Levain/ports/index.ts':
        "export { configureLevainZoneTableBuilder } from './configureLevainZoneTableBuilder';\nexport type { LevainZoneTableBuilder } from './configureLevainZoneTableBuilder';\n",
    'src/modules/Levain/useCases/autoLoadSamples.ts':
        "import { configuredLevainZoneTableBuilder } from '../ports/configureLevainZoneTableBuilder';\nexport const autoLoadSamples = configuredLevainZoneTableBuilder;\n",
    'src/modules/Levain/useCases/index.ts':
        "export { autoLoadSamples } from './autoLoadSamples';\nexport { relayedLevainBuilderFill } from './__tests__/fillRelay';\n",
    // A test helper may re-export the fill; the barrel re-exporting that helper is the escape.
    'src/modules/Levain/useCases/__tests__/fillRelay.ts':
        "export { configureLevainZoneTableBuilder as relayedLevainBuilderFill } from '../../ports/configureLevainZoneTableBuilder';\n",
    'src/modules/Arrangement/useCases/refillLevainBuilder.ts':
        "import { configureLevainZoneTableBuilder } from '#/modules/Levain/ports';\nconfigureLevainZoneTableBuilder(() => Promise.reject(new Error('x')));\n",
    'src/modules/Arrangement/useCases/loadLevain.ts':
        "import { autoLoadSamples } from '#/modules/Levain/useCases';\nexport const loadLevain = autoLoadSamples;\n",
    'src/modules/Arrangement/__tests__/fillLevainFixture.ts':
        "import { configureLevainZoneTableBuilder } from '#/modules/Levain/ports';\nexport const fixture = configureLevainZoneTableBuilder;\n",
    'src/modules/Arrangement/testing/levainHarness.ts':
        "import { configureLevainZoneTableBuilder } from '#/modules/Levain/ports';\nexport const harness = configureLevainZoneTableBuilder;\n",
    'src/modules/Arrangement/useCases/loadLevainHarness.ts':
        "import { harness } from '../testing/levainHarness';\nexport const loadLevainHarness = harness;\n",
    // A ports file is application code: it may not reach IO, worklets or workers directly.
    'src/modules/Levain/ports/zoneRuntimeReach.ts':
        "import { zoneStore } from '../repositories/zoneStore';\nimport { zoneProcessor } from '../worklets/zoneProcessor';\nimport { zoneDecoder } from '../workers/zoneDecoder';\nexport const zoneRuntimeReach = [zoneStore, zoneProcessor, zoneDecoder];\n",
    'src/modules/Levain/repositories/zoneStore.ts': 'export const zoneStore = 1;\n',
    'src/modules/Levain/worklets/zoneProcessor.ts': 'export const zoneProcessor = 2;\n',
    'src/modules/Levain/workers/zoneDecoder.ts': 'export const zoneDecoder = 3;\n',
    // A ports barrel re-exports its own folder only.
    'src/modules/Project/ports/index.ts':
        "export { projectOriginalMediaPort } from './projectOriginalMediaPort';\nexport type { OriginalMediaProvider } from './projectOriginalMediaPort';\nexport { projectMediaReader } from '../useCases/projectMediaReader';\n",
    'src/modules/Project/useCases/projectMediaReader.ts':
        "import { projectOriginalMediaPort } from '../ports/projectOriginalMediaPort';\nexport const projectMediaReader = projectOriginalMediaPort;\n",
    'src/routes/root.ts':
        "import { configureLevainZoneTableBuilder } from '#/modules/Levain/ports';\nexport const root = configureLevainZoneTableBuilder;\n",
    'src/helpers/builderShape.ts':
        "import type { LevainZoneTableBuilder } from '../modules/Levain/ports';\nexport function isBuilder(builder: LevainZoneTableBuilder): boolean {\n    return typeof builder === 'function';\n}\n",
    'src/modules/Project/ports/projectOriginalMediaPort.ts':
        'export type OriginalMediaProvider = () => string;\nexport const projectOriginalMediaPort = { configure: (provider: OriginalMediaProvider): void => void provider };\n',
    'src/modules/Arrangement/useCases/refillProjectMedia.ts':
        "import { projectOriginalMediaPort } from '#/modules/Project/ports';\nprojectOriginalMediaPort.configure(() => 'x');\n",
    'src/helpers/mediaShape.ts':
        "import type { OriginalMediaProvider } from '../modules/Project/ports';\nexport function isProvider(provider: OriginalMediaProvider): boolean {\n    return typeof provider === 'function';\n}\n",
    'src/app/bootstrap.ts':
        "import { configureLevainZoneTableBuilder } from '#/modules/Levain/ports';\nimport { projectOriginalMediaPort } from '#/modules/Project/ports';\nconfigureLevainZoneTableBuilder(() => Promise.resolve());\nprojectOriginalMediaPort.configure(() => 'x');\n",
    ...layerImportersOfLevainPort(),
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
        fixtureRoot = mkdtempSync(join(tmpdir(), 'ports-barrel-composition-root-'));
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

    it('rejects every importer of a ports barrel outside src/app and test helpers, and only those', async () => {
        await expect(cruiseFixture([findRule(mainConfig, RULE_NAME)])).resolves.toEqual([
            `${RULE_NAME}: src/helpers/builderShape.ts -> src/modules/Levain/ports/index.ts`,
            `${RULE_NAME}: src/helpers/mediaShape.ts -> src/modules/Project/ports/index.ts`,
            `${RULE_NAME}: src/modules/Arrangement/useCases/refillLevainBuilder.ts -> src/modules/Levain/ports/index.ts`,
            `${RULE_NAME}: src/modules/Arrangement/useCases/refillProjectMedia.ts -> src/modules/Project/ports/index.ts`,
            `${RULE_NAME}: src/routes/root.ts -> src/modules/Levain/ports/index.ts`,
        ]);
    });

    it('rejects a type-only import of a ports barrel on the types cruise', async () => {
        await expect(cruiseFixture([findRule(typeConfig, `${RULE_NAME}-type-only`)])).resolves.toEqual([
            `${RULE_NAME}-type-only: src/helpers/builderShape.ts -> src/modules/Levain/ports/index.ts`,
            `${RULE_NAME}-type-only: src/helpers/mediaShape.ts -> src/modules/Project/ports/index.ts`,
        ]);
    });

    it('rejects production code that imports a test helper, so no helper carries a fill onto a barrel', async () => {
        await expect(cruiseFixture([findRule(mainConfig, 'not-to-test-helper')])).resolves.toEqual([
            'not-to-test-helper: src/modules/Arrangement/useCases/loadLevainHarness.ts -> src/modules/Arrangement/testing/levainHarness.ts',
            'not-to-test-helper: src/modules/Levain/useCases/index.ts -> src/modules/Levain/useCases/__tests__/fillRelay.ts',
        ]);
    });

    it('keeps every layer barred from useCases/ away from a ports file too', async () => {
        const ruleNames = [...new Set(Object.values(PURE_LAYER_RULES))];
        const expected = Object.entries(PURE_LAYER_RULES)
            .map(
                ([layerFile, ruleName]) =>
                    `${ruleName}: src/modules/Levain/${layerFile} -> src/modules/Levain/ports/configureLevainZoneTableBuilder.ts`
            )
            .sort();

        await expect(cruiseFixture(ruleNames.map((name) => findRule(mainConfig, name)))).resolves.toEqual(expected);
    });

    // The whole main ruleset pins every rule that names ports/: each forbidden edge
    // appears once, and the composition root's and the module's own legal edges
    // (bootstrap to both barrels, Levain's use case reading its port file) stay clean.
    it('flags exactly the ports edges the ADR forbids under the whole main ruleset', async () => {
        const portFile = 'src/modules/Levain/ports/configureLevainZoneTableBuilder.ts';
        await expect(cruiseFixture(mainConfig.forbidden)).resolves.toEqual([
            `components-no-usecase-access: src/modules/Levain/presentations/components/ZoneBadge.ts -> ${portFile}`,
            'contract-barrel-scope: src/modules/Project/ports/index.ts -> src/modules/Project/useCases/projectMediaReader.ts',
            `engine-no-own-application-layers: src/modules/Levain/engine/zoneEngine.ts -> ${portFile}`,
            `events-are-pure: src/modules/Levain/events/zoneEvent.ts -> ${portFile}`,
            'helpers-no-module-imports: src/helpers/builderShape.ts -> src/modules/Levain/ports/index.ts',
            'helpers-no-module-imports: src/helpers/mediaShape.ts -> src/modules/Project/ports/index.ts',
            `models-are-pure: src/modules/Levain/models/zoneShape.ts -> ${portFile}`,
            'module-runtime-no-worker-imports: src/modules/Levain/ports/zoneRuntimeReach.ts -> src/modules/Levain/workers/zoneDecoder.ts',
            'module-runtime-no-worklet-imports: src/modules/Levain/ports/zoneRuntimeReach.ts -> src/modules/Levain/worklets/zoneProcessor.ts',
            'not-to-test-helper: src/modules/Arrangement/useCases/loadLevainHarness.ts -> src/modules/Arrangement/testing/levainHarness.ts',
            'not-to-test-helper: src/modules/Levain/useCases/index.ts -> src/modules/Levain/useCases/__tests__/fillRelay.ts',
            `${RULE_NAME}: src/helpers/builderShape.ts -> src/modules/Levain/ports/index.ts`,
            `${RULE_NAME}: src/helpers/mediaShape.ts -> src/modules/Project/ports/index.ts`,
            `${RULE_NAME}: src/modules/Arrangement/useCases/refillLevainBuilder.ts -> src/modules/Levain/ports/index.ts`,
            `${RULE_NAME}: src/modules/Arrangement/useCases/refillProjectMedia.ts -> src/modules/Project/ports/index.ts`,
            `${RULE_NAME}: src/routes/root.ts -> src/modules/Levain/ports/index.ts`,
            `repositories-no-business: src/modules/Levain/repositories/zoneRepository.ts -> ${portFile}`,
            `services-must-stay-pure: src/modules/Levain/services/zoneService.ts -> ${portFile}`,
            `transformers-must-stay-pure: src/modules/Levain/transformers/zoneTransformer.ts -> ${portFile}`,
            'usecases-only-write-boundary-to-repositories: src/modules/Levain/ports/zoneRuntimeReach.ts -> src/modules/Levain/repositories/zoneStore.ts',
            `validators-must-stay-pure: src/modules/Levain/validators/zoneValidator.ts -> ${portFile}`,
            `workers-no-module-runtime-imports: src/modules/Levain/workers/zoneWorker.ts -> ${portFile}`,
            `worklets-no-module-runtime-imports: src/modules/Levain/worklets/zoneWorklet.ts -> ${portFile}`,
        ]);
    });
});
