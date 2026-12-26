import { checkBeatWindows } from './beatWindow';
import { isRecord } from './dsp';
import { checkDemoDiscontinuities, parseExpectations } from './scenarioExpectations';
import { fail, readKebab, readObject, readOptionalNumber, readString, type Errors } from './scenarioFields';
import { parseSteps } from './scenarioSteps';
import { SCENARIO_SCHEMA, type ParseScenarioResult, type ScenarioEngine, type ScenarioFixture } from './scenarioTypes';

export * from './scenarioTypes';

const TOP_LEVEL_KEYS = ['schema', 'id', 'description', 'fixture', 'engine', 'steps', 'expectations'];

function parseFixture(value: unknown, errors: Errors): ScenarioFixture | undefined {
    const source = readObject(value, '/fixture', ['kind', 'template'], errors);
    if (source === undefined) {
        return undefined;
    }
    if (source.kind !== 'template') {
        fail(errors, '/fixture/kind', `unknown fixture kind ${JSON.stringify(source.kind)}; allowed: template`);
        return undefined;
    }
    const template = readKebab(source, 'template', '/fixture', errors);
    return template === undefined ? undefined : { kind: 'template', template };
}

function parseEngine(value: unknown, errors: Errors): ScenarioEngine | undefined {
    const source = readObject(value, '/engine', ['sampleRate', 'bufferFrames'], errors);
    if (source === undefined) {
        return undefined;
    }
    const sampleRate = readOptionalNumber(source, 'sampleRate', '/engine', errors, 'positiveInteger');
    const bufferFrames = readOptionalNumber(source, 'bufferFrames', '/engine', errors, 'positiveInteger');
    return { sampleRate, bufferFrames };
}

/** Capture ids declared by capture steps; a repeated id is an error at the repeating step. */
function declaredCaptureIds(value: unknown, errors: Errors): Set<string> {
    const ids = new Set<string>();
    if (!Array.isArray(value)) {
        return ids;
    }
    for (const [index, step] of value.entries()) {
        if (!isRecord(step) || step.kind !== 'capture' || typeof step.id !== 'string') {
            continue;
        }
        if (ids.has(step.id)) {
            fail(errors, `/steps/${index}/id`, `duplicate capture id ${JSON.stringify(step.id)}`);
        }
        ids.add(step.id);
    }
    return ids;
}

export function parseScenario(json: unknown): ParseScenarioResult {
    const errors: Errors = [];
    const source = readObject(json, '', TOP_LEVEL_KEYS, errors);
    if (source === undefined) {
        return { ok: false, errors };
    }
    if (source.schema !== SCENARIO_SCHEMA) {
        fail(errors, '/schema', `must be ${JSON.stringify(SCENARIO_SCHEMA)}`);
    }
    const id = readKebab(source, 'id', '', errors);
    const description = readString(source, 'description', '', errors);
    const fixture = parseFixture(source.fixture, errors);
    const engine = source.engine === undefined ? undefined : parseEngine(source.engine, errors);
    const captureIds = declaredCaptureIds(source.steps, errors);
    const steps = parseSteps(source.steps, errors);
    const expectations = parseExpectations(source.expectations, captureIds, errors);
    if (fixture !== undefined && expectations !== undefined) {
        checkDemoDiscontinuities(fixture.template, expectations, errors);
    }
    if (fixture !== undefined && steps !== undefined && expectations !== undefined) {
        checkBeatWindows(fixture.template, steps, expectations, errors);
    }
    if (
        errors.length > 0 ||
        id === undefined ||
        description === undefined ||
        fixture === undefined ||
        steps === undefined ||
        expectations === undefined
    ) {
        return { ok: false, errors };
    }
    return {
        ok: true,
        scenario: {
            schema: SCENARIO_SCHEMA,
            id,
            description,
            fixture,
            engine,
            steps,
            expectations,
        },
    };
}
