import { describe, expect, it } from 'vitest';

import {
    ALWAYS_ACTIVE_HOLDOVER,
    CrustRestTracker,
    EffectRestGate,
    GlutenRestTracker,
    GrinderRestTracker,
    KneadGlideTracker,
    OUTPUT_QUIET_THRESHOLD,
    ProofRestTracker,
    fillSilentChannels,
    firstNonZeroChannelFrame,
    firstNonZeroFrame,
    isBlockSilent,
    isOutputQuiet,
} from '../effectRestGate';

describe('effectRestGate silence & quiet helpers', () => {
    it('detects zero, negative zero, mid-block non-zero, and non-finite samples in firstNonZeroFrame', () => {
        const silentL = new Float32Array(128);
        const silentR = new Float32Array(128);
        silentL[12] = -0;
        silentR[44] = -0;
        expect(firstNonZeroFrame(silentL, silentR, 128)).toBe(-1);
        expect(isBlockSilent(silentL, silentR, 128)).toBe(true);

        const activeR = new Float32Array(128);
        activeR[73] = 1e-7;
        expect(firstNonZeroFrame(silentL, activeR, 128)).toBe(73);
        expect(isBlockSilent(silentL, activeR, 128)).toBe(false);

        const activeL = new Float32Array(128);
        activeL[19] = -0.25;
        expect(firstNonZeroFrame(activeL, activeR, 128)).toBe(19);

        // Non-finite values must wake immediately so sanitization runs.
        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const badL = new Float32Array(128);
            badL[64] = bad;
            expect(firstNonZeroFrame(badL, silentR, 128)).toBe(64);
            expect(isBlockSilent(badL, silentR, 128)).toBe(false);
        }

        // Mono and undefined channel handling.
        expect(firstNonZeroFrame(undefined, undefined, 128)).toBe(-1);
        expect(firstNonZeroFrame(activeL, undefined, 128)).toBe(19);
        expect(firstNonZeroFrame(undefined, activeR, 128)).toBe(73);
    });

    it('finds the earliest non-zero frame across multiple channels', () => {
        const ch0 = new Float32Array(128);
        const ch1 = new Float32Array(128);
        const ch2 = new Float32Array(128);
        ch0[90] = 0.5;
        ch1[17] = -0.25;
        ch2[5] = 0.75;

        expect(firstNonZeroChannelFrame([ch0, ch1, ch2], 2, 128)).toBe(17);
        expect(firstNonZeroChannelFrame([ch0, ch1, ch2], 3, 128)).toBe(5);
        expect(firstNonZeroChannelFrame([new Float32Array(128), undefined], 2, 128)).toBe(-1);
    });

    it('enforces the -240 dBFS OUTPUT_QUIET_THRESHOLD and rejects non-finite outputs', () => {
        expect(OUTPUT_QUIET_THRESHOLD).toBe(1e-12);
        const quietL = new Float32Array(64).fill(1e-12);
        const quietR = new Float32Array(64).fill(-1e-12);
        expect(isOutputQuiet(quietL, quietR, 64)).toBe(true);

        const tailR = new Float32Array(64).fill(1e-12);
        tailR[40] = 1e-11;
        expect(isOutputQuiet(quietL, tailR, 64)).toBe(false);

        for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            const badOut = new Float32Array(64);
            badOut[3] = bad;
            expect(isOutputQuiet(badOut, quietR, 64)).toBe(false);
        }
    });

    it('zeroes all defined channels in fillSilentChannels', () => {
        const ch0 = new Float32Array(8).fill(0.5);
        const ch1 = new Float32Array(8).fill(-0.5);
        fillSilentChannels([ch0, ch1]);
        expect(Array.from(ch0)).toEqual(Array.from({ length: 8 }, () => 0));
        expect(Array.from(ch1)).toEqual(Array.from({ length: 8 }, () => 0));
    });
});

describe('EffectRestGate lifecycle', () => {
    it('accumulates holdover across quiet blocks and wakes on input or alwaysActive', () => {
        const gate = new EffectRestGate();
        expect(gate.isResting).toBe(false);
        expect(gate.restedBlocks).toBe(0);

        const holdover = 300;
        expect(gate.shouldSkip(holdover, true)).toBe(false);
        expect(gate.recordProcessed(holdover, true, 128)).toBe(false);
        expect(gate.isResting).toBe(false);

        expect(gate.recordProcessed(holdover, true, 128)).toBe(false);
        expect(gate.isResting).toBe(false);

        // Crosses 300 frames -> enters rest on this exact transition only.
        expect(gate.recordProcessed(holdover, true, 128)).toBe(true);
        expect(gate.isResting).toBe(true);

        // Subsequent silent blocks skip and increment restedBlocks, while recordProcessed does not re-emit transition.
        expect(gate.shouldSkip(holdover, true)).toBe(true);
        expect(gate.restedBlocks).toBe(1);
        expect(gate.shouldSkip(holdover, true)).toBe(true);
        expect(gate.restedBlocks).toBe(2);

        // Non-silent input wakes immediately.
        expect(gate.shouldSkip(holdover, false)).toBe(false);
        expect(gate.isResting).toBe(false);

        // Loud output resets holdover accumulator.
        expect(gate.recordProcessed(holdover, true, 256)).toBe(false);
        expect(gate.recordProcessed(holdover, false, 128)).toBe(false);
        expect(gate.recordProcessed(holdover, true, 256)).toBe(false);
        expect(gate.isResting).toBe(false);
        expect(gate.recordProcessed(holdover, true, 128)).toBe(true);
        expect(gate.isResting).toBe(true);

        // ALWAYS_ACTIVE_HOLDOVER wakes and never skips.
        expect(gate.shouldSkip(ALWAYS_ACTIVE_HOLDOVER, true)).toBe(false);
        expect(gate.isResting).toBe(false);
        expect(gate.recordProcessed(ALWAYS_ACTIVE_HOLDOVER, true, 1024)).toBe(false);
        expect(gate.isResting).toBe(false);
    });
});

describe('Policy trackers', () => {
    it('CrustRestTracker matches CrustBody holdover across style, algorithm, release, and lookahead', () => {
        const tracker = new CrustRestTracker();
        // Default: Transparent (320ms), lookahead 2ms -> (0.32 * 18 + 0.002 + 0.15) * 48000 = 283776
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil((0.32 * 18 + 0.002 + 0.15) * 48_000));

        // Style 2 -> Wall (12ms)
        tracker.updateParam('style', 2);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil((0.012 * 18 + 0.002 + 0.15) * 48_000));

        // Algorithm 6 -> Safe (450ms), lookahead 5ms
        tracker.updateParam('algorithm', 6);
        tracker.updateParam('lookahead', 5);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil((0.45 * 18 + 0.005 + 0.15) * 48_000));

        // Manual release overrides algorithm when releaseAuto=0 and release>0
        tracker.updateParam('releaseAuto', 0);
        tracker.updateParam('release', 100);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil((0.1 * 18 + 0.005 + 0.15) * 48_000));
    });

    it('GlutenRestTracker enforces VCA auto floor, Opto 48.5s floor, blend opto, and diode recovery', () => {
        const tracker = new GlutenRestTracker();
        // Default: VCA auto -> max(300, 619) = 619ms
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * Math.max(1.0, 0.619 * 24 + 0.25)));

        // Opto topology (1) -> 48.5s floor
        tracker.updateParam('topology', 1);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * 48.5));

        // Diode topology (3), recovery step 5 -> 1500ms, plus blendAmount into opto -> 48.5s floor
        tracker.updateParam('topology', 3);
        tracker.updateParam('recovery', 5);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * (1.5 * 24 + 0.25)));

        tracker.updateParam('blendTopology', 1);
        tracker.updateParam('blendAmount', 0.25);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * 48.5));

        // Style 1 (FET 250ms) with blend turned off
        tracker.updateParam('blendAmount', 0);
        tracker.updateParam('style', 1);
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * (0.25 * 24 + 0.25)));
    });

    it('ProofRestTracker tracks max release across 9 slots plus latency samples', () => {
        const tracker = new ProofRestTracker();
        expect(tracker.holdoverFrames(48_000, 128)).toBe(128 + Math.ceil(48_000 * (0.1 * 18 + 0.25)));

        tracker.updateParam('lim_release', 400);
        tracker.updateParam('dyneq_band2_release', 1200);
        expect(tracker.holdoverFrames(48_000, 256)).toBe(256 + Math.ceil(48_000 * (1.2 * 18 + 0.25)));
    });

    it('GrinderRestTracker computes holdover, keeps AlwaysActive above 5000ms, and restores defaults', () => {
        const tracker = new GrinderRestTracker();
        // Default sagRecovery 200ms -> tau = 420ms -> 0.42*18 + 0.1 = 7.66s
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * (0.42 * 18 + 0.1)));

        // Enable preCompressor with 6000ms release -> AlwaysActive
        tracker.updateParam('preCompressorEnabled', 1);
        tracker.updateParam('preCompressorRelease', 6000);
        expect(tracker.holdoverFrames(48_000)).toBe(ALWAYS_ACTIVE_HOLDOVER);

        // Restoring preCompressorEnabled returns to finite holdover
        tracker.restoreParam('preCompressorEnabled');
        expect(tracker.holdoverFrames(48_000)).toBe(Math.ceil(48_000 * (0.42 * 18 + 0.1)));

        // Sag recovery > 2381ms (tau > 5000ms) -> AlwaysActive
        tracker.updateParam('sagRecovery', 2500);
        expect(tracker.holdoverFrames(48_000)).toBe(ALWAYS_ACTIVE_HOLDOVER);
    });

    it('KneadGlideTracker stays unwinding until appliedShift settles within 0.001 semitones', () => {
        const glide = new KneadGlideTracker(48_000);
        expect(glide.isUnwinding(0)).toBe(false);

        // Engage +2 semitones over 16 blocks (2048 samples = 1 analysis frame) with 200ms retune
        for (let b = 0; b < 16; b++) {
            glide.advance(128, 2048, 2, 200);
        }
        expect(glide.appliedShift).toBeGreaterThan(0.3);
        expect(glide.isUnwinding(0)).toBe(true);

        // Unwind toward 0: still unwinding after 10 analysis frames (~427ms)
        for (let f = 0; f < 10; f++) {
            glide.advance(2048, 2048, 0, 200);
        }
        expect(glide.appliedShift).toBeGreaterThan(0.01);
        expect(glide.isUnwinding(0)).toBe(true);

        // Continue until settled below 0.001 semitones -> snaps to 0
        for (let f = 0; f < 40; f++) {
            glide.advance(2048, 2048, 0, 200);
        }
        expect(glide.appliedShift).toBe(0);
        expect(glide.isUnwinding(0)).toBe(false);

        // Instant retune (0ms) snaps immediately
        glide.advance(2048, 2048, 3, 0);
        expect(glide.appliedShift).toBe(3);
        glide.advance(2048, 2048, 0, 0);
        expect(glide.appliedShift).toBe(0);
    });
});
