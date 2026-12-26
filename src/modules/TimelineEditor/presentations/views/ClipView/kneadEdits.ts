import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';
import { updateClipKneadState } from '#/modules/Knead/useCases';
import { quantizeCentsToScale } from '#/utils/Music/MusicalScale';
import { notifyUser } from '#/utils/Notification/notifyUser';

export const correctPitchToScale = (clipId: string, keyRoot: number, scaleName: string): void => {
    if (!clipId) {
        return;
    }
    updateClipKneadState(clipId, (state) => ({
        ...state,
        blobs: state.blobs.map((blob) => ({
            ...blob,
            pitchCenterCents: quantizeCentsToScale(blob.pitchCenterCents, keyRoot, scaleName),
        })),
    }));
    notifyUser('Pitch corrected to scale.', 'success');
};

export const buildPitchCommitAction = (
    clipId: string,
    contour: PitchContour | undefined,
    kneadState: KneadClipState | undefined,
    canCommitPitchEdit: boolean
) => {
    if (!contour || !kneadState || !canCommitPitchEdit) {
        return null;
    }
    // Each blob carries the pitch the analysis found and the pitch the user
    // dragged it to; their difference is the shift to render over that span.
    //
    // `originalPitchCenterCents` is optional in the persisted blob shape, so it
    // rehydrates as undefined for anything written before the field existed. A
    // bare subtraction would yield NaN, `JSON.stringify` would emit null, and
    // the Rust side's `from_str(...).unwrap_or_default()` fails the WHOLE array
    // on one bad element — so a single legacy blob would silently discard every
    // other blob's edit, render a zero shift, repoint the clip and close the
    // gate. Same fallback the Knead worklet applies: no original, no shift.
    const segments = kneadState.blobs
        .map((blob) => {
            const originalCents = blob.originalPitchCenterCents;
            const baseCents = Number.isFinite(originalCents) ? originalCents : blob.pitchCenterCents;
            return {
                start_time_ms: blob.startTime * 1000,
                end_time_ms: blob.endTime * 1000,
                shift_semitones: (blob.pitchCenterCents - baseCents) / 100,
            };
        })
        .filter(
            (segment) =>
                Number.isFinite(segment.start_time_ms) &&
                Number.isFinite(segment.end_time_ms) &&
                Number.isFinite(segment.shift_semitones)
        );
    if (segments.length === 0) {
        return null;
    }
    return {
        type: 'commitPitchEdit' as const,
        payload: {
            clipId,
            segments,
            contour,
            retuneSpeedMs: kneadState.retuneSpeedMs,
            formantPreserve: kneadState.formantPreserve,
        },
    };
};
