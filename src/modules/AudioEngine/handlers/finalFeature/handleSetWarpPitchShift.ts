import { audioWarpStore, DEFAULT_WARP_SETTINGS } from '#/modules/ElasticAudio/stores';
import { setPitchShift } from '#/modules/ElasticAudio/useCases';
import { createExpectedValueHandler } from '#/utils/createExpectedValueHandler';
import { createExpectedValueSessionEntryValidator } from '#/utils/createExpectedValueSessionEntryValidator';

function normalizeZero(value: number): number {
    return value === 0 ? 0 : value;
}

function clampPitchShiftSemitones(semitones: number): number {
    return normalizeZero(Math.max(-24, Math.min(24, semitones)));
}

export const handleSetWarpPitchShift = createExpectedValueHandler<'setWarpPitchShift', number>({
    canReportConflict: true,
    label: () => 'Set Warp Pitch Shift',
    admits: (action) =>
        Number.isFinite(action.payload.semitones) &&
        (action.payload.expectedSemitones === undefined || Number.isFinite(action.payload.expectedSemitones)),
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
    expected: (action) => {
        const expectedSemitones = action.payload.expectedSemitones;
        if (expectedSemitones === undefined || !Number.isFinite(expectedSemitones)) {
            return undefined;
        }
        return normalizeZero(expectedSemitones);
    },
    read: (action, context) => {
        const state = audioWarpStore.value;
        if (!state) {
            return undefined;
        }
        let semitones = normalizeZero(
            (state.clipSettings.get(action.payload.clipId) ?? DEFAULT_WARP_SETTINGS).pitchShiftSemitones
        );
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
        setPitchShift(action.payload.clipId, normalizeZero(action.payload.semitones));
        return { status: 'written' };
    },
    validateSessionEntry: createExpectedValueSessionEntryValidator({
        // `describe` writes `requested`, which clamps and normalizes zero, rather than the raw payload value.
        normalizeWritten: clampPitchShiftSemitones,
        readLeg: (action) => {
            if (action === null || action === undefined || action.type !== 'setWarpPitchShift') {
                return null;
            }
            const { clipId, semitones, expectedSemitones } = action.payload;
            return { target: clipId, value: semitones, expected: expectedSemitones };
        },
    }),
});
