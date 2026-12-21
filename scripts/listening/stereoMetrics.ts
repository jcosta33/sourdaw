import { amplitudeToDb, type Channels } from './dsp';

const WINDOW_SECONDS = 0.4;
/** Windows where either channel is below this are too quiet for a meaningful correlation. */
const QUIET_DBFS = -70;

export type StereoMetrics = {
    correlation: number | null;
    minWindowCorrelation: number | null;
    minWindowTimeSeconds: number | null;
};

type Pair = { correlation: number | null; rmsLeft: number; rmsRight: number };

function correlate(left: Float32Array, right: Float32Array, start: number, end: number): Pair {
    const count = end - start;
    let sumLeft = 0;
    let sumRight = 0;
    for (let index = start; index < end; index++) {
        sumLeft += left[index]!;
        sumRight += right[index]!;
    }
    const meanLeft = sumLeft / count;
    const meanRight = sumRight / count;
    let covariance = 0;
    let varianceLeft = 0;
    let varianceRight = 0;
    let squaresLeft = 0;
    let squaresRight = 0;
    for (let index = start; index < end; index++) {
        const a = left[index]! - meanLeft;
        const b = right[index]! - meanRight;
        covariance += a * b;
        varianceLeft += a * a;
        varianceRight += b * b;
        squaresLeft += left[index]! ** 2;
        squaresRight += right[index]! ** 2;
    }
    const denominator = Math.sqrt(varianceLeft * varianceRight);
    return {
        correlation: denominator > 0 ? covariance / denominator : null,
        rmsLeft: Math.sqrt(squaresLeft / count),
        rmsRight: Math.sqrt(squaresRight / count),
    };
}

/** Pearson correlation of channels 0 and 1; null for mono. */
export function measureStereo(channels: Channels, length: number, sampleRate: number): StereoMetrics | null {
    const left = channels[0];
    const right = channels[1];
    if (left === undefined || right === undefined || length === 0) {
        return null;
    }
    const windowFrames = Math.round(WINDOW_SECONDS * sampleRate);
    let minimum: number | null = null;
    let minimumTime: number | null = null;
    for (let start = 0; start + windowFrames <= length; start += windowFrames) {
        const pair = correlate(left, right, start, start + windowFrames);
        if (
            pair.correlation === null ||
            amplitudeToDb(pair.rmsLeft) < QUIET_DBFS ||
            amplitudeToDb(pair.rmsRight) < QUIET_DBFS
        ) {
            continue;
        }
        if (minimum === null || pair.correlation < minimum) {
            minimum = pair.correlation;
            minimumTime = start / sampleRate;
        }
    }
    return {
        correlation: correlate(left, right, 0, length).correlation,
        minWindowCorrelation: minimum,
        minWindowTimeSeconds: minimumTime,
    };
}
