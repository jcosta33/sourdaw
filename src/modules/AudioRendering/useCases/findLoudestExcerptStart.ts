function sumOfSquares(channels: readonly Float32Array[], start: number, end: number): number {
    return channels.reduce(
        (total, channel) => total + channel.subarray(start, end).reduce((sum, sample) => sum + sample * sample, 0),
        0
    );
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
    const energies = Array.from({ length: Math.ceil(totalFrames / step) }, (_unused, index) =>
        sumOfSquares(channels, index * step, (index + 1) * step)
    );
    const windowSteps = Math.floor(excerptFrames / step);
    let loudestStep = 0;
    let loudestEnergy = -1;
    for (let first = 0; first + windowSteps <= energies.length; first++) {
        const energy = energies.slice(first, first + windowSteps).reduce((total, value) => total + value, 0);
        if (energy > loudestEnergy) {
            loudestStep = first;
            loudestEnergy = energy;
        }
    }
    return Math.min(loudestStep * step, lastStart);
}
