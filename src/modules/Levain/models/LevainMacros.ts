export const LEVAIN_MACRO_PARAM_IDS = [
    'macroDynamics',
    'macroExpression',
    'macroVibrato',
    'macroTightness',
    'macroSpace',
    'macroTone',
    'macroAttack',
    'macroRelease',
] as const;

export type LevainMacroParamId = (typeof LEVAIN_MACRO_PARAM_IDS)[number];

export const LEVAIN_MACRO_DEFAULTS = [0.5, 1.0, 0.0, 0.5, 0.5, 0.5, 0.5, 0.5] as const;

const MACRO_PARAM_ID_BY_LABEL: Readonly<Record<string, LevainMacroParamId>> = {
    Dynamics: 'macroDynamics',
    Expression: 'macroExpression',
    Vibrato: 'macroVibrato',
    Tightness: 'macroTightness',
    Space: 'macroSpace',
    Tone: 'macroTone',
    Attack: 'macroAttack',
    Release: 'macroRelease',
};

/** Resolve a Levain performance knob's project parameter id by its meaning label. */
export function getLevainMacroParamId(label: string): LevainMacroParamId | undefined {
    return Object.hasOwn(MACRO_PARAM_ID_BY_LABEL, label) ? MACRO_PARAM_ID_BY_LABEL[label] : undefined;
}

/** Return the patch `macros` tuple index for a Levain macro parameter id. */
export function getLevainMacroIndex(paramId: LevainMacroParamId): number {
    return LEVAIN_MACRO_PARAM_IDS.indexOf(paramId);
}

/** Clamp a Levain performance knob value to its `[0, 1]` unit range. */
export function clampLevainMacroValue(value: number): number {
    return Math.max(0, Math.min(1, value));
}

/** Read one saved macro knob position from `parameterValues`, or `undefined` when absent or non-finite. */
export function readSavedLevainMacro(
    parameterValues: Readonly<Record<string, number>>,
    paramId: LevainMacroParamId
): number | undefined {
    if (!Object.hasOwn(parameterValues, paramId)) {
        return undefined;
    }
    const value = parameterValues[paramId];
    return value !== undefined && Number.isFinite(value) ? clampLevainMacroValue(value) : undefined;
}

/** Read only the macro knob positions explicitly saved in `parameterValues`. */
export function readSavedLevainMacros(
    parameterValues: Readonly<Record<string, number>>
): Partial<Record<LevainMacroParamId, number>> {
    const saved: Partial<Record<LevainMacroParamId, number>> = {};
    for (const paramId of LEVAIN_MACRO_PARAM_IDS) {
        const value = readSavedLevainMacro(parameterValues, paramId);
        if (value !== undefined) {
            saved[paramId] = value;
        }
    }
    return saved;
}
