import { configureDualMonoPannerInput } from '#/utils/audioLevelLaw';

import { type OfflineDeviceNode } from '../types';

// ── Stereo Widener ───────────────────────────────────────────────────────

// Web Audio reads a highpass filter's Q in decibels, so Butterworth's 1/√2 is -3.01 dB.
const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);

/** Web Audio's default filter Q, in the decibels a highpass reads it in: the legacy filter's resonance. */
const LEGACY_MONO_BASS_Q_DB = 1;

type MonoBassPaths = {
    monoBassFilter: BiquadFilterNode;
    monoBassFilterSecondStage: BiquadFilterNode;
    monoBassLegacyFilter: BiquadFilterNode;
    monoBassSteepGain: GainNode;
    monoBassLegacyGain: GainNode;
};

/** The side signal's two mono-bass paths: the steep Linkwitz-Riley pair and the legacy filter, each behind its gain. */
function createMonoBassPaths(ctx: BaseAudioContext): MonoBassPaths {
    const monoBassFilter = ctx.createBiquadFilter();
    monoBassFilter.type = 'highpass'; // Highpass the Side signal to remove bass from stereo field
    monoBassFilter.frequency.value = 200;
    monoBassFilter.Q.value = BUTTERWORTH_Q_DB;

    // Two Butterworth stages in series make a 4th-order Linkwitz-Riley high-pass:
    // -6 dB at the crossover, 24 dB/oct below it, no gain above unity.
    const monoBassFilterSecondStage = ctx.createBiquadFilter();
    monoBassFilterSecondStage.type = 'highpass';
    monoBassFilterSecondStage.frequency.value = 200;
    monoBassFilterSecondStage.Q.value = BUTTERWORTH_Q_DB;

    // Steep Mono Bass off is the old graph's single resonant high-pass (ADR 0067). Both filters run
    // all the time, so the switch crossfades these two gains instead of rewriting live coefficients
    // (ADR 0069).
    const monoBassLegacyFilter = ctx.createBiquadFilter();
    monoBassLegacyFilter.type = 'highpass';
    monoBassLegacyFilter.frequency.value = 200;
    monoBassLegacyFilter.Q.value = LEGACY_MONO_BASS_Q_DB;

    const monoBassSteepGain = ctx.createGain();
    monoBassSteepGain.gain.value = 1;

    const monoBassLegacyGain = ctx.createGain();
    monoBassLegacyGain.gain.value = 0;

    return { monoBassFilter, monoBassFilterSecondStage, monoBassLegacyFilter, monoBassSteepGain, monoBassLegacyGain };
}

/** Wire the side signal through both mono-bass paths and into the width gain. */
function connectMonoBassPaths(sideSum: GainNode, sideGain: GainNode, paths: MonoBassPaths): void {
    const { monoBassFilter, monoBassFilterSecondStage, monoBassLegacyFilter, monoBassSteepGain, monoBassLegacyGain } =
        paths;
    sideSum.connect(monoBassFilter);
    monoBassFilter.connect(monoBassFilterSecondStage);
    monoBassFilterSecondStage.connect(monoBassSteepGain);
    monoBassSteepGain.connect(sideGain);
    sideSum.connect(monoBassLegacyFilter);
    monoBassLegacyFilter.connect(monoBassLegacyGain);
    monoBassLegacyGain.connect(sideGain);
}

export function createStereoWidener(ctx: BaseAudioContext): OfflineDeviceNode {
    const input = ctx.createGain();
    configureDualMonoPannerInput(input);
    const output = ctx.createGain();
    const splitter = ctx.createChannelSplitter(2);
    const merger = ctx.createChannelMerger(2);

    // Mid = (L + R) * 0.5
    // Side = (L - R) * 0.5

    const midSum = ctx.createGain();
    midSum.gain.value = 0.5; // (L+R) * 0.5

    const sideSum = ctx.createGain();
    sideSum.gain.value = 0.5; // Will be L - R * 0.5

    const rightInvert = ctx.createGain();
    rightInvert.gain.value = -1; // -R

    const midGain = ctx.createGain();
    midGain.gain.value = 1;

    const sideGain = ctx.createGain();
    sideGain.gain.value = 1;

    const monoBassPaths = createMonoBassPaths(ctx);
    const { monoBassFilter, monoBassFilterSecondStage, monoBassLegacyFilter, monoBassSteepGain, monoBassLegacyGain } =
        monoBassPaths;

    const sideInvert = ctx.createGain();
    sideInvert.gain.value = -1; // -S for Right channel reconstruction

    // Side Level trim, in dB on the knob, applied after the width control and
    // before the decode matrix; 0 dB (gain 1) leaves the side path untouched.
    const sideLevel = ctx.createGain();
    sideLevel.gain.value = 1;

    input.connect(splitter);

    // Create Mid: L + R
    splitter.connect(midSum, 0);
    splitter.connect(midSum, 1);

    // Create Side: L - R
    splitter.connect(sideSum, 0); // L
    splitter.connect(rightInvert, 1); // R
    rightInvert.connect(sideSum); // -R

    // Apply width control
    midSum.connect(midGain);

    // Side goes through highpass to keep bass mono, then width, then level
    connectMonoBassPaths(sideSum, sideGain, monoBassPaths);
    sideGain.connect(sideLevel);

    // Decode Matrix: L = M + S, R = M - S
    sideLevel.connect(sideInvert);

    // Left Out: M + S
    midGain.connect(merger, 0, 0);
    sideLevel.connect(merger, 0, 0);

    // Right Out: M - S
    midGain.connect(merger, 0, 1);
    sideInvert.connect(merger, 0, 1);

    merger.connect(output);

    return {
        inputNode: input,
        outputNode: output,
        nodes: [
            input,
            output,
            splitter,
            merger,
            midSum,
            sideSum,
            rightInvert,
            midGain,
            sideGain,
            monoBassFilter,
            sideInvert,
            sideLevel,
            // Appended: callers read the earlier nodes by position.
            monoBassFilterSecondStage,
            monoBassLegacyFilter,
            monoBassSteepGain,
            monoBassLegacyGain,
        ],
        namedNodes: {
            input,
            output,
            splitter,
            merger,
            midSum,
            sideSum,
            rightInvert,
            midGain,
            sideGain,
            monoBassFilter,
            sideInvert,
            sideLevel,
            monoBassFilterSecondStage,
            monoBassLegacyFilter,
            monoBassSteepGain,
            monoBassLegacyGain,
        },
    };
}
