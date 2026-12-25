import { placeRecordingClipStart } from '#/modules/Arrangement/useCases';

import { getTempoAtBeat, samplesToBeat, secondsBetweenBeats, type TempoChange } from '../../models/TempoMap';

import { trimPreRollHead } from './trimPreRollHead';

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
    recordPointSeconds: number;
    rollLeadBeats: number;
    sampleZeroWrapped: boolean;
    originSeconds: number;
    tempoChanges: readonly TempoChange[];
    defaultTempo: number;
    audioContext: Pick<AudioContext, 'createBuffer'>;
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
        recordPointSeconds,
        rollLeadBeats,
        sampleZeroWrapped,
        tempoChanges,
        defaultTempo,
        audioContext,
    } = input;
    let captureBuffer = buffer;
    let originSeconds = input.originSeconds;
    let trimSeconds = 0;

    if (!sampleZeroWrapped && rollLeadBeats > 0 && placeRecordingClipStart(clipId, recordPointBeat) < recordPointBeat) {
        const trimmed = trimPreRollHead(buffer, recordPointSeconds - originSeconds, audioContext);
        if (trimmed.kind === 'empty') {
            return {
                kind: 'discard',
                warning:
                    'Recording discarded — the take was shorter than its pre-roll, so nothing audible was captured.',
            };
        }
        captureBuffer = trimmed.buffer;
        trimSeconds = trimmed.trimmedSeconds;
        originSeconds += trimSeconds;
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
        const reason = trimSeconds > 0 ? 'pre-roll' : 'latency offset';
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
