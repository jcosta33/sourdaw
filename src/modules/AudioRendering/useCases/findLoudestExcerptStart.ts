/** Indexed loops: a callback per sample froze the app for seconds on a long stereo render. */
function sumOfSquares(channels: readonly Float32Array[], start: number, end: number): number {
    let total = 0;
    for (const channel of channels) {
        const stop = Math.min(end, channel.length);
        let sum = 0;
        for (let frame = start; frame < stop; frame++) {
            const sample = channel[frame] ?? 0;
            sum += sample * sample;
        }
        total += sum;
    }
    return total;
}

/**
 * The frame the loudest `excerptFrames` begin at, by energy summed over steps of `stepFrames`. The
 * earliest of equally loud positions wins, so the same audio and length always give the same frame.
 */
export function findLoudestExcerptStart(input: {
    channels: readonly Float32Array[];
    excerptFrames: number;
    stepFrames: number;
}): number {
    const { channels, excerptFrames } = input;
    const totalFrames = channels[0]?.length ?? 0;
    const lastStart = totalFrames - excerptFrames;
    if (lastStart <= 0) {
        return 0;
    }
    const step = Math.max(1, Math.min(input.stepFrames, excerptFrames));
    let currentStart = 0;
    let currentEnergy = sumOfSquares(channels, 0, excerptFrames);
    let loudestStart = 0;
    let loudestEnergy = currentEnergy;
    while (currentStart < lastStart) {
        const nextStart = Math.min(currentStart + step, lastStart);
        const leavingEnergy = sumOfSquares(channels, currentStart, nextStart);
        const enteringEnergy = sumOfSquares(channels, currentStart + excerptFrames, nextStart + excerptFrames);
        currentEnergy += enteringEnergy - leavingEnergy;
        if (currentEnergy > loudestEnergy) {
            loudestStart = nextStart;
            loudestEnergy = currentEnergy;
        }
        currentStart = nextStart;
    }
    return loudestStart;
}
