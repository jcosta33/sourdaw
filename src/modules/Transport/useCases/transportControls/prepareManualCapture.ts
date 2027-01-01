import { placeRecordingClipStart } from '#/modules/Arrangement/useCases';

import { getTempoAtBeat, samplesToBeat, secondsBetweenBeats, type TempoChange } from '../../models/TempoMap';
import { isAtOrBeforeCaptureCutoff } from '../../services/captureClockCutoff';

import { type createRecordingCaptureClocks } from './createRecordingCaptureClocks';
import { trimPreRollHead } from './trimPreRollHead';

type CaptureClock = ReturnType<ReturnType<typeof createRecordingCaptureClocks>['create']>;
type PrepareCaptureClock = Pick<
    CaptureClock,
    'nativeOwned' | 'nativeHistory' | 'latencySeconds' | 'discontinuityAtContextSeconds' | 'relocation'
>;

type OriginTempoContext = {
    rolledAtContextSeconds: number | null;
    rollTempoChanges: readonly TempoChange[] | null;
    rollDefaultTempo: number | null;
};

/**
 * True when sample zero sits after a native wrap or after a browser loop wrap
 * or follow-action jump between roll start and `sampleZero - latencySeconds`.
 */
function hasSampleZeroCrossedDiscontinuity(
    captureClock: PrepareCaptureClock,
    hold: Pick<OriginTempoContext, 'rolledAtContextSeconds'>,
    sampleZeroContextSeconds: number
): boolean {
    if (captureClock.nativeOwned) {
        return captureClock.nativeHistory.hasWrappedBefore(sampleZeroContextSeconds);
    }
    const rolledAtContextSeconds = hold.rolledAtContextSeconds;
    if (rolledAtContextSeconds === null) {
        return false;
    }
    return captureClock.discontinuityAtContextSeconds.some(
        (at) =>
            at > rolledAtContextSeconds &&
            isAtOrBeforeCaptureCutoff(at, sampleZeroContextSeconds, captureClock.latencySeconds)
    );
}

/**
 * Record-point song time in the same tempo map that produced `rawOriginSeconds`:
 * the adopted relocation snapshot when present, otherwise the roll/admission map.
 */
function resolveOriginRecordPointSeconds(input: {
    relocation: CaptureClock['relocation'];
    hold: OriginTempoContext;
    admissionChanges: readonly TempoChange[];
    admissionTempo: number;
    recordPointBeat: number;
}): number {
    const snapshot = input.relocation?.tempoSnapshot;
    const changes = snapshot ? snapshot.changes : (input.hold.rollTempoChanges ?? input.admissionChanges);
    const defaultTempo = snapshot ? snapshot.defaultTempo : (input.hold.rollDefaultTempo ?? input.admissionTempo);
    return secondsBetweenBeats(changes, 0, input.recordPointBeat, defaultTempo);
}

type CapturePlacementInput = {
    originSeconds: number;
    recordPointBeat: number;
    rollLeadBeats: number;
    tempoChanges: readonly TempoChange[];
    defaultTempo: number;
};

type CapturePlacement = {
    startBeat: number;
    audioOffsetBeats: number;
    capture: { provisionalStartBeat: number; mediaOriginSeconds: number };
};

/**
 * Where a capture's clip opens on the timeline and how far into the file it
 * enters.
 *
 * A take recorded from the top of the song has its origin before beat 0.
 * Clamping the clip to the timeline must not take the media with it: the clip
 * starts at 0 and its content offset skips the pre-origin samples (#4662).
 *
 * Non-wrapped pre-roll takes keep the pre-roll head as a non-destructive
 * handle: the clip opens at the record point and the pre-roll head is skipped
 * through the same offset, so the take neither shifts nor grows by the
 * pre-roll.
 *
 * A loop recording begun inside the loop has passes reaching before the record
 * point; the commit opens the clip at its earliest pass instead, writing the
 * offset in the same unit, so no pass sounds outside its clip. For wrapped
 * pre-roll takes, `prepareManualCapture` trims the pre-roll head up to the
 * record point before caching so the clip opens silently from the loop start to
 * the record point (matching a take without pre-roll) instead of playing the
 * pre-roll audio.
 *
 * The offset is in the unit the readers seek in, not a timeline span.
 * `scheduleAudioClips` and `projectOfflineAudioClipPlaybacks` turn
 * `audioOffsetBeats` into a file position at the one tempo governing the clip's
 * start beat, without integrating the tempo map across the offset. So it is the
 * capture's lead-in before the clip's first beat in seconds, converted at that
 * tempo, and the file is entered at exactly the capture time of that beat.
 * `startBeat - audioOffsetBeats` lands on the capture's origin beat (the law
 * #2050 introduced for punched takes) only while the tempo is constant across
 * the offset span; across a tempo change it is not the origin beat.
 *
 * `capture` is where the media truly begins, pre-roll lead and latency
 * included, as the commit needs it: the recorder minted every take against the
 * record point, and the commit places them against the clip's media.
 */
function placeCapture(input: CapturePlacementInput): CapturePlacement {
    const { originSeconds, recordPointBeat, rollLeadBeats, tempoChanges, defaultTempo } = input;
    const originBeat = samplesToBeat(tempoChanges, originSeconds, defaultTempo, 1);
    const capture = { provisionalStartBeat: recordPointBeat, mediaOriginSeconds: originSeconds };
    const prerollTrimBeat = rollLeadBeats > 0 ? recordPointBeat : 0;
    const startBeat = Math.max(0, originBeat, prerollTrimBeat);
    // The clip opens on the origin itself: nothing precedes it in the file, and
    // the two conversions below would only leave float noise.
    if (startBeat === originBeat) {
        return { startBeat, audioOffsetBeats: 0, capture };
    }
    const leadInSeconds = secondsBetweenBeats(tempoChanges, 0, startBeat, defaultTempo) - originSeconds;
    const startBeatTempo = getTempoAtBeat(tempoChanges, startBeat, defaultTempo);
    return { startBeat, audioOffsetBeats: (leadInSeconds * startBeatTempo) / 60, capture };
}

type PrepareManualCaptureInput = {
    buffer: AudioBuffer;
    clipId: string;
    recordPointBeat: number;
    rollLeadBeats: number;
    originSeconds: number;
    tempoChanges: readonly TempoChange[];
    defaultTempo: number;
    audioContext: Pick<AudioContext, 'createBuffer'>;
    captureClock: PrepareCaptureClock;
    hold: OriginTempoContext;
    sampleZeroContextSeconds: number;
    admissionChanges: readonly TempoChange[];
    admissionTempo: number;
};

type PrepareManualCaptureResult =
    | {
          kind: 'ready';
          buffer: AudioBuffer;
          trimSeconds: number;
          startBeat: number;
          exactEndBeat: number;
          audioOffsetBeats: number;
          capture: { provisionalStartBeat: number; mediaOriginSeconds: number };
      }
    | { kind: 'discard'; warning: string };

/**
 * Prepare a completed manual audio capture for caching and commit: trim the
 * pre-roll head for wrapped loop takes, place the clip against the timeline,
 * and discard empty captures before anything is cached or committed.
 */
export function prepareManualCapture(input: PrepareManualCaptureInput): PrepareManualCaptureResult {
    const {
        buffer,
        clipId,
        recordPointBeat,
        rollLeadBeats,
        tempoChanges,
        defaultTempo,
        audioContext,
        captureClock,
        hold,
        sampleZeroContextSeconds,
        admissionChanges,
        admissionTempo,
    } = input;
    let captureBuffer = buffer;
    let originSeconds = input.originSeconds;
    let trimSeconds = 0;

    const sampleZeroDiscontinuous = hasSampleZeroCrossedDiscontinuity(captureClock, hold, sampleZeroContextSeconds);
    if (
        !sampleZeroDiscontinuous &&
        rollLeadBeats > 0 &&
        placeRecordingClipStart(clipId, recordPointBeat) < recordPointBeat
    ) {
        const originRecordPointSeconds = resolveOriginRecordPointSeconds({
            relocation: captureClock.relocation,
            hold,
            admissionChanges,
            admissionTempo,
            recordPointBeat,
        });
        const trimmed = trimPreRollHead(buffer, originRecordPointSeconds - originSeconds, audioContext);
        if (trimmed.kind === 'empty') {
            return {
                kind: 'discard',
                warning:
                    'Recording discarded — the take was shorter than its pre-roll, so nothing audible was captured.',
            };
        }
        captureBuffer = trimmed.buffer;
        trimSeconds = trimmed.trimmedSeconds;
        if (trimmed.kind === 'trimmed') {
            const overshootSeconds = originSeconds + trimSeconds - originRecordPointSeconds;
            const completionRecordPointSeconds = secondsBetweenBeats(tempoChanges, 0, recordPointBeat, defaultTempo);
            originSeconds = completionRecordPointSeconds + overshootSeconds;
        }
    }

    const { startBeat, audioOffsetBeats, capture } = placeCapture({
        originSeconds,
        recordPointBeat,
        rollLeadBeats,
        tempoChanges,
        defaultTempo,
    });
    const exactEndBeat = samplesToBeat(tempoChanges, originSeconds + captureBuffer.duration, defaultTempo, 1);
    // A capture shorter than the offset that precedes it ends before the
    // timeline begins: `startBeat` clamps to 0 and nothing audible remains.
    // Refuse it before anything is cached or committed, matching the
    // scheduler's own `playDuration <= 0` do-not-start rule.
    if (exactEndBeat <= startBeat) {
        const reason = trimSeconds > 0 || rollLeadBeats > 0 ? 'pre-roll' : 'latency offset';
        return {
            kind: 'discard',
            warning: `Recording discarded — the take was shorter than its ${reason}, so nothing audible was captured.`,
        };
    }

    return {
        kind: 'ready',
        buffer: captureBuffer,
        trimSeconds,
        startBeat,
        exactEndBeat,
        audioOffsetBeats,
        capture,
    };
}
