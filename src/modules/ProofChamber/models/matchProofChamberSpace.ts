import {
    BOOLEAN_ENGINE_FIELDS,
    expandSpacePreset,
    NUMERIC_ENGINE_FIELDS,
    SPACE_PRESETS,
    type ProofChamberEngineState,
    type SpaceType,
} from './ProofChamberState';

const SETTING_TOLERANCE = 1e-6;

function isSpaceType(value: string): value is SpaceType {
    return Object.hasOwn(SPACE_PRESETS, value);
}

const SPACE_TYPES = Object.keys(SPACE_PRESETS).filter(isSpaceType);

function hasSpaceSettings(state: ProofChamberEngineState, space: SpaceType): boolean {
    const preset = expandSpacePreset(space);
    if (state.algorithm !== preset.algorithm) {
        return false;
    }

    const numbersAgree = NUMERIC_ENGINE_FIELDS.every(
        (field) => Math.abs(state[field] - preset[field]) <= SETTING_TOLERANCE
    );
    const switchesAgree = BOOLEAN_ENGINE_FIELDS.every((field) => state[field] === preset[field]);

    return numbersAgree && switchesAgree;
}

/**
 * The space whose settings the state still holds, or null once any has moved. The stored `space` is not read: it is
 * not saved with the project.
 */
export function matchProofChamberSpace(state: ProofChamberEngineState): SpaceType | null {
    return SPACE_TYPES.find((space) => hasSpaceSettings(state, space)) ?? null;
}
