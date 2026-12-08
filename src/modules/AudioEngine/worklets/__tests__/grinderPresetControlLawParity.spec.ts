import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
    GRINDER_NEURAL_CONV_WEIGHT_PARAM_PREFIX,
    GRINDER_NEURAL_CONV_WEIGHTS_PER_LAYER,
    GRINDER_NEURAL_CUSTOM_TIER_KEY,
    GRINDER_NEURAL_MAX_CONV_LAYERS,
    GRINDER_NEURAL_MODEL_MODE_KEY,
    GRINDER_NEURAL_MODEL_SLOT_KEY,
    GRINDER_NEURAL_PROFILE_SCALAR_FIELDS,
    GRINDER_NEURAL_TIER_INDEX,
} from '#/utils/grinderNeuralParameterLaw';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '../../../../../../');
const WORKLET_CONTROL_PATH = join(REPO_ROOT, 'src/modules/AudioEngine/worklets/grinderPresetControl.ts');

function readWorkletControlSource(): string {
    return readFileSync(WORKLET_CONTROL_PATH, 'utf8');
}

function parseTierIndexBlock(source: string): Record<string, number> {
    const match = /const NEURAL_TIER_INDEX[^=]*=\s*\{([\s\S]*?)\};/.exec(source);
    if (!match?.[1]) {
        throw new Error('Could not find NEURAL_TIER_INDEX in grinderPresetControl.ts');
    }
    const entries: Array<[string, number]> = [];
    for (const entryMatch of match[1].matchAll(/(\w+)\s*:\s*(\d+)/g)) {
        const key = entryMatch[1];
        const value = entryMatch[2];
        if (key !== undefined && value !== undefined) {
            entries.push([key, Number(value)]);
        }
    }
    return Object.fromEntries(entries);
}

function parseControlTuples(source: string): Array<[string, string]> {
    const match = /const NEURAL_MODEL_CONTROLS\s*=\s*\[([\s\S]*?)\]\s*as const;/.exec(source);
    if (!match?.[1]) {
        throw new Error('Could not find NEURAL_MODEL_CONTROLS in grinderPresetControl.ts');
    }
    const tuples: Array<[string, string]> = [];
    for (const tupleMatch of match[1].matchAll(/\[\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/g)) {
        const field = tupleMatch[1];
        const param = tupleMatch[2];
        if (field !== undefined && param !== undefined) {
            tuples.push([field, param]);
        }
    }
    return tuples;
}

/**
 * Worklets remain isolated from `#/utils/`, so `grinderPresetControl.ts`
 * restates the Grinder neural parameter law rather than importing it.
 * This parity spec pins every restated constant and owner pointer comment
 * to `src/utils/grinderNeuralParameterLaw.ts`.
 */
describe('grinderPresetControl worklet neural law parity', () => {
    it('matches GRINDER_NEURAL_MAX_CONV_LAYERS, GRINDER_NEURAL_CONV_WEIGHTS_PER_LAYER, and key literals in grinderPresetControl.ts', () => {
        const source = readWorkletControlSource();
        expect(source).toContain(`const MAX_NEURAL_CONV_LAYERS = ${GRINDER_NEURAL_MAX_CONV_LAYERS};`);
        expect(source).toContain(`const NEURAL_CONV_WEIGHTS_PER_LAYER = ${GRINDER_NEURAL_CONV_WEIGHTS_PER_LAYER};`);
        expect(source).toContain(`const NEURAL_MODEL_MODE_KEY = '${GRINDER_NEURAL_MODEL_MODE_KEY}';`);
        expect(source).toContain(`const NEURAL_MODEL_SLOT_KEY = '${GRINDER_NEURAL_MODEL_SLOT_KEY}';`);
        expect(source).toContain(`const NEURAL_CUSTOM_TIER_KEY = '${GRINDER_NEURAL_CUSTOM_TIER_KEY}';`);
        expect(source).toContain(
            `const NEURAL_CONV_WEIGHT_PARAM_PREFIX = '${GRINDER_NEURAL_CONV_WEIGHT_PARAM_PREFIX}';`
        );
    });

    it('uses the restated mode and slot key constants in applyBuiltinModelSlot and applyPresetScalars', () => {
        const source = readWorkletControlSource();
        const presetHelpers = source.slice(source.indexOf('function applyBuiltinModelSlot('));
        expect(presetHelpers).not.toContain(`'${GRINDER_NEURAL_MODEL_MODE_KEY}'`);
        expect(presetHelpers).not.toContain(`'${GRINDER_NEURAL_MODEL_SLOT_KEY}'`);
        expect(presetHelpers).toContain('NEURAL_MODEL_MODE_KEY');
        expect(presetHelpers).toContain('NEURAL_MODEL_SLOT_KEY');
    });

    it('matches GRINDER_NEURAL_TIER_INDEX entries exactly', () => {
        const source = readWorkletControlSource();
        expect(parseTierIndexBlock(source)).toEqual(GRINDER_NEURAL_TIER_INDEX);
    });

    it('matches GRINDER_NEURAL_PROFILE_SCALAR_FIELDS tuples in exact order', () => {
        const source = readWorkletControlSource();
        expect(parseControlTuples(source)).toEqual(
            GRINDER_NEURAL_PROFILE_SCALAR_FIELDS.map(([field, param]) => [field, param])
        );
    });

    it('points back at src/utils/grinderNeuralParameterLaw.ts and this parity spec', () => {
        const source = readWorkletControlSource();
        expect(source).toContain('src/utils/grinderNeuralParameterLaw.ts');
        expect(source).toContain('grinderPresetControlLawParity.spec.ts');
    });
});
