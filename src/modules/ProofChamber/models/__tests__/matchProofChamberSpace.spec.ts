import { describe, expect, it } from 'vitest';

import { matchProofChamberSpace } from '../matchProofChamberSpace';
import {
    BOOLEAN_ENGINE_FIELDS,
    DEFAULT_PARAMS,
    expandSpacePreset,
    NUMERIC_ENGINE_FIELDS,
    type SpaceType,
} from '../ProofChamberState';

const EVERY_SPACE: readonly SpaceType[] = [
    'hall',
    'room',
    'plate',
    'chamber',
    'cathedral',
    'shimmer',
    'infinite',
    'spring',
];

describe('matchProofChamberSpace', () => {
    it.each(EVERY_SPACE)('names the %s space from its own settings', (space) => {
        expect(matchProofChamberSpace(expandSpacePreset(space))).toBe(space);
    });

    it('reads the settings and not the stored space, which a project does not save', () => {
        expect(matchProofChamberSpace({ ...expandSpacePreset('cathedral'), space: 'hall' })).toBe('cathedral');
    });

    it('allows for a rounding difference far below one step of any control', () => {
        const state = expandSpacePreset('hall');

        expect(matchProofChamberSpace({ ...state, decay: state.decay + 1e-9 })).toBe('hall');
    });

    it.each(NUMERIC_ENGINE_FIELDS)('names no space once %s has moved', (field) => {
        const state = expandSpacePreset('hall');

        expect(matchProofChamberSpace({ ...state, [field]: state[field] + 0.001 })).toBeNull();
    });

    it.each(BOOLEAN_ENGINE_FIELDS)('names no space once %s has switched', (field) => {
        const state = expandSpacePreset('hall');

        expect(matchProofChamberSpace({ ...state, [field]: !state[field] })).toBeNull();
    });

    it('names no space once the algorithm has changed', () => {
        expect(matchProofChamberSpace({ ...expandSpacePreset('hall'), algorithm: 'fdn-8' })).toBeNull();
    });

    it('names no space for a device that nothing has been loaded into', () => {
        expect(matchProofChamberSpace(DEFAULT_PARAMS)).toBeNull();
    });
});
