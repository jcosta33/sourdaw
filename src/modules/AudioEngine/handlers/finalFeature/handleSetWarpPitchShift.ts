import { audioWarpStore, DEFAULT_WARP_SETTINGS } from '#/modules/ElasticAudio/stores';
import { setPitchShift } from '#/modules/ElasticAudio/useCases';
import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';

function clampPitchShiftSemitones(semitones: number): number {
    return Math.max(-24, Math.min(24, semitones));
}

export const handleSetWarpPitchShift = createExpectedValueHandler<'setWarpPitchShift', number>({
    canReportConflict: true,
    label: () => 'Set Warp Pitch Shift',
    refuse: (action) => {
        if (
            !Number.isFinite(action.payload.semitones) ||
            (action.payload.expectedSemitones !== undefined && !Number.isFinite(action.payload.expectedSemitones))
        ) {
            return { status: 'conflict', reason: 'Pitch shift semitones must be finite.' };
        }
        return null;
    },
    requested: (action) => clampPitchShiftSemitones(action.payload.semitones),
    expected: (action) => action.payload.expectedSemitones,
    read: (action, context) => {
        const state = audioWarpStore.value;
        if (!state) {
            return undefined;
        }
        let semitones = (state.clipSettings.get(action.payload.clipId) ?? DEFAULT_WARP_SETTINGS).pitchShiftSemitones;
        for (const earlier of context?.actions.slice(0, context.actionIndex) ?? []) {
            if (
                earlier.type === 'setWarpPitchShift' &&
                earlier.payload.clipId === action.payload.clipId &&
                Number.isFinite(earlier.payload.semitones)
            ) {
                semitones = clampPitchShiftSemitones(earlier.payload.semitones);
            }
        }
        return semitones;
    },
    withExpected: (action, semitones, expectedSemitones) => ({
        type: 'setWarpPitchShift',
        payload: { clipId: action.payload.clipId, semitones, expectedSemitones },
    }),
    write: (action) => {
        if (!audioWarpStore.value) {
            return { status: 'no-write' };
        }
        setPitchShift(action.payload.clipId, action.payload.semitones);
        return { status: 'written' };
    },
});
