import { clampClipFadeInDurationSeconds } from '#/utils/clipFadeScheduleClamp';

type PrepareCapturedLoopInput = {
    buffer: AudioBuffer;
    compensationSeconds: number;
    createBuffer: (channels: number, length: number, sampleRate: number) => AudioBuffer;
};

/** Shift the capture earlier while retaining the measured number of frames per pass. */
export function prepareCapturedLoop({
    buffer,
    compensationSeconds,
    createBuffer,
}: PrepareCapturedLoopInput): AudioBuffer | null {
    const { length, sampleRate, numberOfChannels } = buffer;
    if (
        !Number.isFinite(compensationSeconds) ||
        compensationSeconds < 0 ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0
    ) {
        return null;
    }
    const shiftFrames = Math.round(compensationSeconds * sampleRate);
    const retainedFrames = length - shiftFrames;
    if (retainedFrames <= 0 || numberOfChannels <= 0) {
        return null;
    }

    const loop = createBuffer(numberOfChannels, length, sampleRate);
    const fadeSeconds = clampClipFadeInDurationSeconds(0, (retainedFrames - 1) / sampleRate);
    const fadeFrames = Math.floor(fadeSeconds * sampleRate);
    for (let channel = 0; channel < numberOfChannels; channel++) {
        const source = buffer.getChannelData(channel);
        const target = loop.getChannelData(channel);
        target.set(source.subarray(shiftFrames));
        // Ramp to zero before the padding as well as at an uncompensated seam.
        for (let frame = 0; frame < fadeFrames; frame++) {
            const tailFrame = retainedFrames - frame - 1;
            const firstSample = target[frame];
            const lastSample = target[tailFrame];
            if (firstSample === undefined || lastSample === undefined) {
                throw new RangeError('Loop fade falls outside the playback PCM buffer.');
            }
            const gain = frame / fadeFrames;
            target[frame] = firstSample * gain;
            target[tailFrame] = lastSample * gain;
        }
    }
    return loop;
}
