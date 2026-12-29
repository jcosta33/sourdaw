/**
 * Writes one built-in synth voice's followed values to its AudioParams, remembering what each last got.
 */

import { type BuiltinSynthRead, type BuiltinSynthVoiceStages } from './createBuiltinSynthVoiceStages';
import { type BuiltinSynthVoiceTarget } from './isBuiltinSynthTargetFollowed';

/**
 * The provisional ending of the envelope, written so that the note plays out on time if no further advance
 * comes: the rest of the held envelope, then the release. Its release has begun once the clock is at
 * `reachedAt`, and `cancelScheduledValues(cancelFrom)` removes all of it.
 */
type ProvisionalEnding = { reachedAt: number; cancelFrom: number; release: number };

type WrittenValue = { value: number; time: number };

/** A value the held envelope reaches, the last of them at note-off. */
type EnvelopeCorner = { time: number; value: number };

/**
 * A ramp starts at the event before it, which on a flat stretch lies well before the last point: holds the
 * level up to that point first. The event stays, being the anchor the next change would have written.
 */
function anchorRampStart(audioParam: AudioParam, last: WrittenValue, previousPoint: number): WrittenValue {
    if (last.time >= previousPoint) {
        return last;
    }
    audioParam.setValueAtTime(last.value, previousPoint);
    return { value: last.value, time: previousPoint };
}

type WriteHeldEnvelopeInput = {
    envelope: AudioParam;
    last: WrittenValue;
    previousPoint: number;
    releaseStart: number;
    corners: readonly EnvelopeCorner[];
};

/**
 * Plays the held envelope on to note-off. Returns where the first event of that stands, and the last
 * event left before it.
 */
function writeHeldEnvelope({ envelope, last, previousPoint, releaseStart, corners }: WriteHeldEnvelopeInput): {
    cancelFrom: number;
    kept: WrittenValue;
} {
    if (corners.every((corner) => corner.value === last.value)) {
        envelope.setValueAtTime(last.value, releaseStart);
        return { cancelFrom: releaseStart, kept: last };
    }
    const kept = anchorRampStart(envelope, last, previousPoint);
    for (const corner of corners) {
        envelope.linearRampToValueAtTime(corner.value, corner.time);
    }
    return { cancelFrom: Math.min(releaseStart, ...corners.map((corner) => corner.time)), kept };
}

function holdTarget(audioParam: AudioParam, currentTime: number, holdTime: number): void {
    if (typeof audioParam.cancelAndHoldAtTime === 'function') {
        audioParam.cancelAndHoldAtTime(holdTime);
        return;
    }
    const value = audioParam.value;
    audioParam.cancelScheduledValues(currentTime);
    audioParam.setValueAtTime(value, holdTime);
}

function holdWrittenTargets({
    targets,
    written,
    currentTime,
    audioTime,
}: {
    targets: ReadonlyMap<BuiltinSynthVoiceTarget, AudioParam>;
    written: ReadonlyMap<BuiltinSynthVoiceTarget, WrittenValue>;
    currentTime: number;
    audioTime: number;
}): boolean {
    const holdTime = Math.max(currentTime, audioTime);
    let envelopeHeld = false;
    for (const target of written.keys()) {
        const audioParam = targets.get(target);
        if (!audioParam) {
            continue;
        }
        holdTarget(audioParam, currentTime, holdTime);
        if (target === 'envelope') {
            envelopeHeld = true;
        }
    }
    return envelopeHeld;
}

type CreateBuiltinSynthVoiceWriterInput = {
    targets: ReadonlyMap<BuiltinSynthVoiceTarget, AudioParam>;
    stages: BuiltinSynthVoiceStages;
    heldEnvelopeCorners: (after: number, read: BuiltinSynthRead) => EnvelopeCorner[];
    /** The context's clock. */
    now: () => number;
};

type BuiltinSynthVoiceWriter = {
    write: (
        time: number,
        previousPoint: number | null,
        valueAt: (target: BuiltinSynthVoiceTarget) => number | null
    ) => void;
    writeProvisionalEnding: (previousPoint: number | null, read: BuiltinSynthRead) => void;
    /** Removes the provisional ending, or returns its release if the audio is already playing it. */
    takeBackProvisionalEnding: () => number | null;
    retireAutomation: (audioTime: number) => boolean;
};

export function createBuiltinSynthVoiceWriter({
    targets,
    stages,
    heldEnvelopeCorners,
    now,
}: CreateBuiltinSynthVoiceWriterInput): BuiltinSynthVoiceWriter {
    const { releaseStart } = stages;
    const written = new Map<BuiltinSynthVoiceTarget, WrittenValue>();
    let provisionalEnding: ProvisionalEnding | null = null;

    function write(
        time: number,
        previousPoint: number | null,
        valueAt: (target: BuiltinSynthVoiceTarget) => number | null
    ): void {
        for (const [target, audioParam] of targets) {
            const value = valueAt(target);
            if (value === null) {
                continue;
            }
            const last = written.get(target);
            if (last === undefined) {
                audioParam.setValueAtTime(value, time);
            } else if (last.value === value) {
                continue;
            } else {
                // Without an anchor the ramp would stretch back across the points that wrote nothing.
                if (previousPoint !== null && last.time < previousPoint) {
                    audioParam.setValueAtTime(last.value, previousPoint);
                }
                audioParam.linearRampToValueAtTime(value, time);
            }
            written.set(target, { value, time });
        }
    }

    function writeProvisionalEnding(previousPoint: number | null, read: BuiltinSynthRead): void {
        const envelope = targets.get('envelope');
        const last = written.get('envelope');
        if (!envelope || !last || previousPoint === null) {
            return;
        }
        const latchedRelease = stages.release();
        if (latchedRelease === null) {
            const release = stages.readRelease(read);
            const corners = heldEnvelopeCorners(previousPoint, read);
            const { cancelFrom, kept } = writeHeldEnvelope({ envelope, last, previousPoint, releaseStart, corners });
            written.set('envelope', kept);
            envelope.linearRampToValueAtTime(0, releaseStart + release);
            provisionalEnding = { reachedAt: releaseStart, cancelFrom, release };
        } else if (last.value !== 0) {
            written.set('envelope', anchorRampStart(envelope, last, previousPoint));
            const releaseEnd = releaseStart + latchedRelease;
            envelope.linearRampToValueAtTime(0, releaseEnd);
            provisionalEnding = { reachedAt: previousPoint, cancelFrom: releaseEnd, release: latchedRelease };
        }
    }

    function takeBackProvisionalEnding(): number | null {
        if (!provisionalEnding) {
            return null;
        }
        const { reachedAt, cancelFrom, release } = provisionalEnding;
        provisionalEnding = null;
        if (now() < reachedAt) {
            targets.get('envelope')?.cancelScheduledValues(cancelFrom);
            return null;
        }
        return release;
    }

    function retireAutomation(audioTime: number): boolean {
        return holdWrittenTargets({ targets, written, currentTime: now(), audioTime });
    }

    return { write, writeProvisionalEnding, takeBackProvisionalEnding, retireAutomation };
}
