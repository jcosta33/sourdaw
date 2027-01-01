import { trackStore } from '#/modules/Arrangement/stores';
import { captureGestureBeat } from '#/modules/Transport/stores';
import {
    LOOP_MODULO_NOISE_TOLERANCE,
    positiveLoopModulo,
    resolveClipLoopAnchorGeometry,
    resolveClipLoopOriginAdvance,
} from '#/utils/clipLoopOrigin';

import { type ClipPlacement, resolveAudibleNoteWindow } from './audibleNoteWindow';

/**
 * Read a clip's arrangement placement from the arrangement store. Clips opened
 * alongside the primary one may live on any track, so every track is searched.
 * An absent MIDI offset or loop flag reads as none.
 */
function resolveClipPlacement(clipId: string): ClipPlacement | undefined {
    for (const track of trackStore.value?.tracks ?? []) {
        const clip = track.clips.find((candidate) => candidate.id === clipId);
        if (clip) {
            return {
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                midiOffsetBeats: clip.midiOffsetBeats ?? 0,
                loopEnabled: clip.loopEnabled ?? false,
                configuredLoopLengthBeats: clip.loopLength,
                loopOriginBeat: clip.loopOriginBeat,
            };
        }
    }
    return undefined;
}

/**
 * Snap modulo float noise (`0.3 - 0.3` modulo `0.3` landing at `loopLength - 1e-16`)
 * back to the pass seam using `LOOP_MODULO_NOISE_TOLERANCE`.
 */
function snapPhaseToLoopSeam(phase: number, loopLengthBeats: number): number {
    if (phase <= LOOP_MODULO_NOISE_TOLERANCE || loopLengthBeats - phase <= LOOP_MODULO_NOISE_TOLERANCE) {
        return 0;
    }
    return phase;
}

/**
 * Convert an arrangement playhead beat into the clip-relative beat the MIDI
 * note transforms expect — MIDI note starts are stored clip-relative, not as
 * arrangement beats. Scheduling projects a stored note onto the loop anchor's
 * geometry (`resolveClipLoopAnchorGeometry`) with each pass opening at
 * `firstPassStartBeat + iteration * loopLengthBeats` and rendering stored beats
 * inside `window = resolveAudibleNoteWindow(placement)`; this is that
 * projection's inverse, snapping float-modulo seam noise within
 * `LOOP_MODULO_NOISE_TOLERANCE` and handling sub-tolerance `headOnSeam` trims
 * via `entryOffsetBeat` so the returned beat matches playback exactly.
 *
 * Returns `undefined` when the playhead sits outside the clip's visible span,
 * any input beat is non-finite, or a looped clip has no finite positive window —
 * a cursor that is not over the clip must not split anything.
 */
function arrangementPlayheadToClipBeat(playheadBeat: number, placement: ClipPlacement): number | undefined {
    if (
        !Number.isFinite(playheadBeat) ||
        !Number.isFinite(placement.startBeat) ||
        !Number.isFinite(placement.endBeat)
    ) {
        return undefined;
    }
    if (playheadBeat < placement.startBeat || playheadBeat >= placement.endBeat) {
        return undefined;
    }
    const window = resolveAudibleNoteWindow(placement);
    if (placement.loopEnabled) {
        if (window === undefined) {
            return undefined;
        }
        const loopLengthBeats = window.windowLengthBeats;
        const advanceBeats = resolveClipLoopOriginAdvance({
            startBeat: placement.startBeat,
            loopOriginBeat: placement.loopOriginBeat,
            loopEnabled: true,
        });
        if (advanceBeats === 0) {
            const phase = snapPhaseToLoopSeam(
                positiveLoopModulo(playheadBeat - placement.startBeat, loopLengthBeats),
                loopLengthBeats
            );
            return phase + placement.midiOffsetBeats;
        }
        const anchorGeometry = resolveClipLoopAnchorGeometry({
            clipStartBeat: placement.startBeat,
            midiOffsetBeats: placement.midiOffsetBeats,
            loopLengthBeats,
            loopAdvanceBeats: advanceBeats,
        });
        const phase = snapPhaseToLoopSeam(
            positiveLoopModulo(playheadBeat - anchorGeometry.firstPassStartBeat, loopLengthBeats),
            loopLengthBeats
        );
        if (anchorGeometry.headOnSeam && anchorGeometry.remainderBeats > 0) {
            const candidate = anchorGeometry.entryOffsetBeat + phase;
            return candidate >= window.endBeat ? candidate - loopLengthBeats : candidate;
        }
        return phase + window.startBeat;
    }
    return playheadBeat - placement.startBeat + placement.midiOffsetBeats;
}

/**
 * The clip-relative beat that sounds at a given song beat, or `undefined` when
 * the clip is not in the arrangement or the song beat is outside it.
 */
export function readClipBeatAtSongBeat(clipId: string, songBeat: number): number | undefined {
    const placement = resolveClipPlacement(clipId);
    if (placement === undefined) {
        return undefined;
    }
    return arrangementPlayheadToClipBeat(songBeat, placement);
}

/**
 * The clip-relative beat under the transport playhead, or `undefined` when the
 * clip is not in the arrangement or the playhead is outside it. Controller and
 * pitch-bend rows share the note coordinates, so keyboard insertion in their
 * lanes reads the same position the piano roll splits at.
 *
 * The beat is the key press's own, stamped by the gesture clock
 * (`captureGestureBeat`), so callers must read it on the key handler's
 * synchronous path.
 */
export function readClipPlayheadBeat(clipId: string): number | undefined {
    return readClipBeatAtSongBeat(clipId, captureGestureBeat());
}
