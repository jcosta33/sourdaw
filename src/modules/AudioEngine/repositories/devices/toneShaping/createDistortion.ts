import { type OfflineDeviceNode } from '../types';

import { makeDistortionCurve } from './makeDistortionCurve';

const OVERSAMPLE: OverSampleType = '4x';

/**
 * A WaveShaper takes its curve over [-1, 1] and clamps the input to that
 * domain. Trimming the dry branch by this power of two before its identity
 * shaper leaves 48 dB of headroom above full scale; restoring it afterwards
 * keeps the dry gain and the float scale exact.
 */
const DRY_SHAPER_HEADROOM = 256;

function makeIdentityCurve(): Float32Array<ArrayBuffer> {
    return new Float32Array([-1, 0, 1]);
}

export function createDistortion(ctx: BaseAudioContext): OfflineDeviceNode {
    const splitter = ctx.createGain();
    const dry = ctx.createGain();
    dry.gain.value = 0.5;
    const wet = ctx.createGain();
    wet.gain.value = 0.5;
    const shaper = ctx.createWaveShaper();
    shaper.curve = makeDistortionCurve(20);
    shaper.oversample = OVERSAMPLE;
    // The dry copy rides the same oversampling path as the wet copy, so the
    // engine delays both branches equally and their mix cannot comb-filter.
    const dryShaper = ctx.createWaveShaper();
    dryShaper.curve = makeIdentityCurve();
    dryShaper.oversample = OVERSAMPLE;
    const dryTrim = ctx.createGain();
    dryTrim.gain.value = 1 / DRY_SHAPER_HEADROOM;
    const dryRestore = ctx.createGain();
    dryRestore.gain.value = DRY_SHAPER_HEADROOM;
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.value = 4000;
    const outputLevel = ctx.createGain();
    outputLevel.gain.value = 1;
    const merger = ctx.createGain();
    splitter.connect(dry);
    dry.connect(dryTrim);
    dryTrim.connect(dryShaper);
    dryShaper.connect(dryRestore);
    dryRestore.connect(merger);
    splitter.connect(shaper);
    shaper.connect(tone);
    tone.connect(outputLevel);
    outputLevel.connect(wet);
    wet.connect(merger);
    return {
        inputNode: splitter,
        outputNode: merger,
        nodes: [splitter, dry, wet, shaper, tone, merger, outputLevel, dryShaper, dryTrim, dryRestore],
        namedNodes: { splitter, dry, wet, shaper, tone, merger, outputLevel, dryShaper, dryTrim, dryRestore },
    };
}
