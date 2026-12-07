import { clampClipFadeInDurationSeconds } from '#/utils/clipFadeScheduleClamp';

type OverdubInput = {
    snapshot: AudioBuffer;
    captured: AudioBuffer;
    captureStartFrame: number;
    playbackStartFrame: number;
    compensationSeconds: number;
    feedback: number;
    createBuffer: AudioContext['createBuffer'];
};

/** Fold latency-corrected PCM onto the sounding loop's frame origin. */
export function prepareLoopStationOverdub(input: OverdubInput): AudioBuffer | null {
    const { snapshot, captured, feedback, createBuffer } = input;
    const { length: period, sampleRate } = snapshot;
    const relativeStart = readCompensatedStart(input);
    if (relativeStart === null) {
        return null;
    }
    // Compensation can place the first captured input just before the initial loop downbeat.
    const phaseFromOrigin = relativeStart % period;
    const firstPhase = phaseFromOrigin < 0 ? phaseFromOrigin + period : phaseFromOrigin;
    const fadeFrames = Math.floor(clampClipFadeInDurationSeconds(0, (period - 1) / sampleRate) * sampleRate);
    const channels = Math.max(snapshot.numberOfChannels, captured.numberOfChannels);
    const mixed = createBuffer(channels, period, sampleRate);

    for (let channel = 0; channel < channels; channel++) {
        const target = mixed.getChannelData(channel);
        const original = snapshot.getChannelData(Math.min(channel, snapshot.numberOfChannels - 1));
        const recorded = captured.getChannelData(Math.min(channel, captured.numberOfChannels - 1));
        target.set(original);

        let phase = firstPhase;
        for (let offset = 0; offset < recorded.length;) {
            const spanLength = Math.min(period - phase, recorded.length - offset);
            const gain = spanLength === period ? feedback : 1;
            mixSpan(target, recorded.subarray(offset, offset + spanLength), { phase, feedback: gain, fadeFrames });
            offset += spanLength;
            phase = 0;
        }
    }
    return mixed;
}

function readCompensatedStart({
    snapshot,
    captured,
    captureStartFrame,
    playbackStartFrame,
    compensationSeconds,
    feedback,
}: OverdubInput): number | null {
    if (
        snapshot.length <= 0 ||
        captured.length <= 0 ||
        snapshot.sampleRate !== captured.sampleRate ||
        !Number.isSafeInteger(captureStartFrame) ||
        !Number.isSafeInteger(playbackStartFrame) ||
        !Number.isFinite(compensationSeconds) ||
        compensationSeconds < 0 ||
        !Number.isFinite(feedback) ||
        feedback < 0 ||
        feedback > 1
    ) {
        return null;
    }
    const alignedStart = captureStartFrame - Math.round(compensationSeconds * snapshot.sampleRate) - playbackStartFrame;
    return Number.isSafeInteger(alignedStart) ? alignedStart : null;
}

function mixSpan(
    target: Float32Array,
    input: Float32Array,
    { phase, feedback, fadeFrames }: { phase: number; feedback: number; fadeFrames: number }
): void {
    for (let offset = 0; offset < input.length; offset++) {
        const frame = phase + offset;
        const previous = target[frame];
        const sample = input[offset];
        if (previous === undefined || sample === undefined) {
            throw new RangeError('Overdub PCM falls outside the loop period.');
        }
        const distanceFromSeam = Math.min(frame, target.length - frame - 1);
        const wetGain = distanceFromSeam < fadeFrames ? distanceFromSeam / fadeFrames : 1;
        target[frame] = previous * feedback + sample * wetGain;
    }
}
