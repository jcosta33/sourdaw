import { clampClipFadeInDurationSeconds } from '#/utils/clipFadeScheduleClamp';

type PrepareCapturedLoopInput = {
    buffer: AudioBuffer;
    compensationSeconds: number;
    createBuffer: (channels: number, length: number, sampleRate: number) => AudioBuffer;
    loopFrames?: number;
};

type ResolveCapturedLoopTailFramesInput = {
    loopFrames: number;
    compensationSeconds: number;
    sampleRate: number;
};

/** Compute the loop seam crossfade length in frames from the shared micro-fade clamp. */
export function readLoopSeamCrossfadeFrames(loopFrames: number, sampleRate: number): number {
    return Math.floor(clampClipFadeInDurationSeconds(0, (loopFrames - 1) / sampleRate) * sampleRate);
}

/** Return the extra capture frames needed after the musical loop end for latency and seam crossfading. */
export function resolveCapturedLoopTailFrames({
    loopFrames,
    compensationSeconds,
    sampleRate,
}: ResolveCapturedLoopTailFramesInput): number | null {
    if (
        !Number.isSafeInteger(loopFrames) ||
        loopFrames <= 0 ||
        !Number.isFinite(compensationSeconds) ||
        compensationSeconds < 0 ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0
    ) {
        return null;
    }
    const shiftFrames = Math.round(compensationSeconds * sampleRate);
    const fadeFrames = readLoopSeamCrossfadeFrames(loopFrames, sampleRate);
    return shiftFrames >= fadeFrames ? shiftFrames : shiftFrames + fadeFrames;
}

function crossfadeLoopSeam(
    target: Float32Array,
    targetStart: number,
    source: Float32Array,
    sourceStart: number,
    spanFrames: number,
    sourceFirst: boolean
): void {
    for (let frame = 0; frame < spanFrames; frame++) {
        const targetIndex = targetStart + frame;
        const targetSample = target[targetIndex];
        const sourceSample = source[sourceStart + frame];
        if (targetSample === undefined || sourceSample === undefined) {
            throw new RangeError('Loop seam crossfade falls outside the captured PCM buffer.');
        }
        const blend = (frame + 1) / (spanFrames + 1);
        target[targetIndex] = sourceFirst
            ? sourceSample * (1 - blend) + targetSample * blend
            : targetSample * (1 - blend) + sourceSample * blend;
    }
}

function applyEdgeFadeFallback(target: Float32Array, targetFrames: number, fadeFrames: number): void {
    for (let frame = 0; frame < fadeFrames; frame++) {
        const tailFrame = targetFrames - frame - 1;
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

function resolveSeamCrossfade(
    targetFrames: number,
    shiftFrames: number,
    totalFrames: number,
    sampleRate: number
): { fadeFrames: number; seamSpan: number; useEndPreStart: boolean } {
    const fadeFrames = readLoopSeamCrossfadeFrames(targetFrames, sampleRate);
    if (fadeFrames <= 0) {
        return { fadeFrames: 0, seamSpan: 0, useEndPreStart: false };
    }
    const preAvailable = shiftFrames;
    const postAvailable = totalFrames - (shiftFrames + targetFrames);
    if (preAvailable >= fadeFrames) {
        return { fadeFrames, seamSpan: fadeFrames, useEndPreStart: true };
    }
    if (postAvailable >= fadeFrames) {
        return { fadeFrames, seamSpan: fadeFrames, useEndPreStart: false };
    }
    if (preAvailable > 0 || postAvailable > 0) {
        const useEndPreStart = preAvailable >= postAvailable;
        return { fadeFrames, seamSpan: useEndPreStart ? preAvailable : postAvailable, useEndPreStart };
    }
    return { fadeFrames, seamSpan: 0, useEndPreStart: false };
}

/** Shift the capture earlier, slice the musical loop period, and crossfade its seam. */
export function prepareCapturedLoop({
    buffer,
    compensationSeconds,
    createBuffer,
    loopFrames,
}: PrepareCapturedLoopInput): AudioBuffer | null {
    const { length, sampleRate, numberOfChannels } = buffer;
    if (
        !Number.isFinite(compensationSeconds) ||
        compensationSeconds < 0 ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0 ||
        numberOfChannels <= 0
    ) {
        return null;
    }

    const shiftFrames = Math.round(compensationSeconds * sampleRate);
    const targetFrames = loopFrames ?? length - shiftFrames;
    if (!Number.isSafeInteger(targetFrames) || targetFrames <= 0 || length < shiftFrames + targetFrames) {
        return null;
    }

    const loop = createBuffer(numberOfChannels, targetFrames, sampleRate);
    const { fadeFrames, seamSpan, useEndPreStart } = resolveSeamCrossfade(
        targetFrames,
        shiftFrames,
        length,
        sampleRate
    );

    for (let channel = 0; channel < numberOfChannels; channel++) {
        const source = buffer.getChannelData(channel);
        const target = loop.getChannelData(channel);
        target.set(source.subarray(shiftFrames, shiftFrames + targetFrames));
        if (fadeFrames <= 0) {
            continue;
        }
        if (seamSpan > 0) {
            const targetStart = useEndPreStart ? targetFrames - seamSpan : 0;
            const sourceStart = useEndPreStart ? shiftFrames - seamSpan : shiftFrames + targetFrames;
            crossfadeLoopSeam(target, targetStart, source, sourceStart, seamSpan, !useEndPreStart);
        } else {
            applyEdgeFadeFallback(target, targetFrames, fadeFrames);
        }
    }
    return loop;
}
