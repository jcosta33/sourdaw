/**
 * Static transfer curve of Chromium's DynamicsCompressorNode, in dB.
 *
 * Mirrors the kernel's `Saturate`: unity up to the threshold, a soft knee that
 * runs from the threshold to threshold + knee, then a straight line of slope
 * 1/ratio. Inside the knee the kernel bends exponentially in the linear
 * domain, `lt + (1 - exp(-k (x - lt))) / k`, with `k` searched so the slope
 * at the knee end equals 1/ratio and the curve joins the ratio line with no
 * corner. Settings are clamped to the node's ranges first, as the node clamps
 * its AudioParams.
 */

import { clampDynamicsCompressorCurve } from '#/utils/dynamicsCompressorMakeupLaw';

const K_SEARCH_STEPS = 15;
const K_SEARCH_MIN = 0.1;
const K_SEARCH_MAX = 10000;
const K_SEARCH_START = 5;
const SLOPE_PROBE = 1.001;

const dbToLinear = (db: number): number => 10 ** (db / 20);
const linearToDb = (linear: number): number => 20 * Math.log10(linear);

const kneeCurve = (x: number, linearThreshold: number, k: number): number => {
    if (x < linearThreshold) {
        return x;
    }
    return linearThreshold + (1 - Math.exp(-k * (x - linearThreshold))) / k;
};

const slopeAt = (x: number, linearThreshold: number, k: number): number => {
    const probe = x * SLOPE_PROBE;
    const yDb = linearToDb(kneeCurve(x, linearThreshold, k));
    const probeDb = linearToDb(kneeCurve(probe, linearThreshold, k));
    return (probeDb - yDb) / (linearToDb(probe) - linearToDb(x));
};

const kneeSharpness = (linearThreshold: number, kneeEnd: number, desiredSlope: number): number => {
    let minK = K_SEARCH_MIN;
    let maxK = K_SEARCH_MAX;
    let k = K_SEARCH_START;
    for (let step = 0; step < K_SEARCH_STEPS; step++) {
        if (slopeAt(kneeEnd, linearThreshold, k) < desiredSlope) {
            maxK = k;
        } else {
            minK = k;
        }
        k = Math.sqrt(minK * maxK);
    }
    return k;
};

export const compressorOutputDb = (inputDb: number, threshold: number, ratioSetting: number, knee: number): number => {
    const { thresholdDb, ratio, kneeDb } = clampDynamicsCompressorCurve({
        thresholdDb: threshold,
        ratio: ratioSetting,
        kneeDb: knee,
    });
    if (inputDb <= thresholdDb) {
        return inputDb;
    }
    const slope = 1 / ratio;
    const linearThreshold = dbToLinear(thresholdDb);
    const kneeEndDb = thresholdDb + Math.max(0, kneeDb);
    if (kneeEndDb === thresholdDb) {
        return thresholdDb + (inputDb - thresholdDb) * slope;
    }
    const kneeEnd = dbToLinear(kneeEndDb);
    const k = kneeSharpness(linearThreshold, kneeEnd, slope);
    const kneeEndOutDb = linearToDb(kneeCurve(kneeEnd, linearThreshold, k));
    if (inputDb >= kneeEndDb) {
        return kneeEndOutDb + (inputDb - kneeEndDb) * slope;
    }
    return linearToDb(kneeCurve(dbToLinear(inputDb), linearThreshold, k));
};
