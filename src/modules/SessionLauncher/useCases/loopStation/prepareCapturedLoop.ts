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

type CrossfadeLoopSeamInput = {
    target: Float32Array;
    targetStart: number;
    source: Float32Array;
    sourceStart: number;
    spanFrames: number;
    sourceFirst: boolean;
};

type SeamCrossfade = {
    fadeFrames: number;
    seamSpan: number;
    useEndPreStart: boolean;
};

/** Compute the loop seam crossfade length in frames from the shared micro-fade clamp. */
function readLoopSeamCrossfadeFrames(loopFrames: number, sampleRate: number): number {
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

function crossfadeLoopSeam({
    target,
    targetStart,
    source,
    sourceStart,
    spanFrames,
    sourceFirst,
}: CrossfadeLoopSeamInput): void {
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

function resolveSeamCrossfade({
    targetFrames,
    shiftFrames,
    totalFrames,
    sampleRate,
}: {
    targetFrames: number;
    shiftFrames: number;
    totalFrames: number;
    sampleRate: number;
}): SeamCrossfade {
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

function resolveCapturedLoopWindow({
    length,
    sampleRate,
    numberOfChannels,
    compensationSeconds,
    loopFrames,
}: {
    length: number;
    sampleRate: number;
    numberOfChannels: number;
    compensationSeconds: number;
    loopFrames: number | undefined;
}): { shiftFrames: number; targetFrames: number } | null {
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
    return { shiftFrames, targetFrames };
}

function populateLoopChannel({
    source,
    target,
    shiftFrames,
    targetFrames,
    seam,
}: {
    source: Float32Array;
    target: Float32Array;
    shiftFrames: number;
    targetFrames: number;
    seam: SeamCrossfade;
}): void {
    target.set(source.subarray(shiftFrames, shiftFrames + targetFrames));
    if (seam.fadeFrames <= 0) {
        return;
    }
    if (seam.seamSpan > 0) {
        crossfadeLoopSeam({
            target,
            targetStart: seam.useEndPreStart ? targetFrames - seam.seamSpan : 0,
            source,
            sourceStart: seam.useEndPreStart ? shiftFrames - seam.seamSpan : shiftFrames + targetFrames,
            spanFrames: seam.seamSpan,
            sourceFirst: !seam.useEndPreStart,
        });
        return;
    }
    applyEdgeFadeFallback(target, targetFrames, seam.fadeFrames);
}

/** Shift the capture earlier, slice the musical loop period, and crossfade its seam. */
export function prepareCapturedLoop({
    buffer,
    compensationSeconds,
    createBuffer,
    loopFrames,
}: PrepareCapturedLoopInput): AudioBuffer | null {
    const { length, sampleRate, numberOfChannels } = buffer;
    const window = resolveCapturedLoopWindow({
        length,
        sampleRate,
        numberOfChannels,
        compensationSeconds,
        loopFrames,
    });
    if (!window) {
        return null;
    }

    const { shiftFrames, targetFrames } = window;
    const loop = createBuffer(numberOfChannels, targetFrames, sampleRate);
    const seam = resolveSeamCrossfade({
        targetFrames,
        shiftFrames,
        totalFrames: length,
        sampleRate,
    });

    for (let channel = 0; channel < numberOfChannels; channel++) {
        populateLoopChannel({
            source: buffer.getChannelData(channel),
            target: loop.getChannelData(channel),
            shiftFrames,
            targetFrames,
            seam,
        });
    }
    return loop;
}
