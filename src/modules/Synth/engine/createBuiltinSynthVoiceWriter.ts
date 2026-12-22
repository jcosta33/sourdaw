/**
 * Writes one built-in synth voice's followed values to its AudioParams, remembering what each last got.
 */

import { type BuiltinSynthRead, type BuiltinSynthVoiceStages } from './createBuiltinSynthVoiceStages';
import { type BuiltinSynthVoiceTarget } from './isBuiltinSynthTargetFollowed';

/**
 * The provisional ending of the envelope, written so that the note ends on time if no further advance
 * comes: the audio plays it from `reachedAt`, and `cancelScheduledValues(cancelFrom)` removes it.
 */
type ProvisionalEnding = { reachedAt: number; cancelFrom: number; release: number };

type WrittenValue = { value: number; time: number };

type CreateBuiltinSynthVoiceWriterInput = {
    targets: ReadonlyMap<BuiltinSynthVoiceTarget, AudioParam>;
    stages: BuiltinSynthVoiceStages;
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
};

export function createBuiltinSynthVoiceWriter({
    targets,
    stages,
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
            envelope.setValueAtTime(last.value, releaseStart);
            envelope.linearRampToValueAtTime(0, releaseStart + release);
            provisionalEnding = { reachedAt: releaseStart, cancelFrom: releaseStart, release };
        } else if (last.value !== 0) {
            // A ramp starts at the event before it, which on a flat stretch lies well before the last point: hold
            // the level up to that point first. It stays, being the anchor the next change would have written.
            if (last.time < previousPoint) {
                envelope.setValueAtTime(last.value, previousPoint);
                written.set('envelope', { value: last.value, time: previousPoint });
            }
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

    return { write, writeProvisionalEnding, takeBackProvisionalEnding };
}
