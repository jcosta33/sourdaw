import { beforeEach, describe, it, expect, vi } from 'vitest';

import { dbToGain, panLawCompensationGain } from '#/utils/audioLevelLaw';

import { createOfflineTrackStrip } from '../createOfflineTrackStrip';

const mocks = vi.hoisted(() => ({
    buildDeviceChain: vi.fn<(...args: unknown[]) => Promise<unknown[]>>(() => Promise.resolve([])),
}));

vi.mock('../../buildDeviceChain', () => ({
    buildDeviceChain: mocks.buildDeviceChain,
}));

function makeOfflineCtx(): OfflineAudioContext {
    return {
        createGain: vi.fn(() => ({ gain: { value: -1 }, connect: vi.fn() })),
        createStereoPanner: vi.fn(() => ({ pan: { value: 0 }, connect: vi.fn() })),
    } as unknown as OfflineAudioContext;
}

describe('createOfflineTrackStrip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.buildDeviceChain.mockResolvedValue([]);
    });

    it('does not acquire a device chain when mixer wiring fails and retries with a fresh strip', async () => {
        const track = { id: 'track', name: 'Track', gain: 1, muted: false, pan: 0, devices: [] };
        const failedContext = makeOfflineCtx();
        const createGain = vi.mocked(failedContext.createGain);
        const nodes = Array.from({ length: 7 }, () => ({ gain: { value: 0 }, connect: vi.fn() }));
        nodes[1]!.connect.mockImplementationOnce(() => {
            throw new Error('mixer connection failed');
        });
        for (const node of nodes) {
            createGain.mockReturnValueOnce(node as unknown as GainNode);
        }

        await expect(createOfflineTrackStrip(failedContext, track)).rejects.toThrow('mixer connection failed');
        expect(mocks.buildDeviceChain).not.toHaveBeenCalled();

        const strip = await createOfflineTrackStrip(makeOfflineCtx(), track);
        expect(mocks.buildDeviceChain).toHaveBeenCalledOnce();
        expect(strip.preFaderTap.connect).toHaveBeenCalledWith(strip.faderNode);
        expect(strip.faderNode.connect).toHaveBeenCalledWith(strip.vcaGainNode);
        expect(strip.vcaGainNode.connect).toHaveBeenCalledWith(strip.postFaderGain);
        expect(strip.postFaderGain.connect).toHaveBeenCalledWith(strip.panNode);
        expect(strip.panNode.connect).toHaveBeenCalledWith(strip.panLawGain);
        expect(strip.panLawGain.connect).toHaveBeenCalledWith(strip.outputNode);
    });

    /// Regression (M-037): the post-fader mute gain zeroed the strip for
    /// muted tracks, so stem exports of muted tracks were digital silence —
    /// contradicting the documented intent that stems carry the track's
    /// content for "later use in a DAW". Scoped to the stem path: the
    /// mixdown keeps baking mute in (PR #616 review — an unconditional
    /// unmute leaked muted-track audio into the mixdown).
    it('keeps the stem audible for a muted track on the stem path', async () => {
        const strip = await createOfflineTrackStrip(
            makeOfflineCtx(),
            {
                id: 'stem-track',
                name: 'Stem track',
                gain: 0.8,
                muted: true,
                pan: 0,
                devices: [],
            },
            { honorMuted: false }
        );

        expect(strip.postFaderGain.gain.value).toBe(1);
    });

    it('up-mixes to dual-mono at the node that feeds the panner, so a mono source takes the stereo pan law like native', async () => {
        const strip = await createOfflineTrackStrip(makeOfflineCtx(), {
            id: 'mono-track',
            name: 'Mono track',
            gain: 0.8,
            muted: false,
            pan: 0,
            devices: [],
        });

        expect(strip.postFaderGain.connect).toHaveBeenCalledWith(strip.panNode);
        expect(strip.postFaderGain.channelCount).toBe(2);
        expect(strip.postFaderGain.channelCountMode).toBe('explicit');
        expect(strip.postFaderGain.channelInterpretation).toBe('speakers');
    });

    it('bakes mute into the strip on the mixdown path (default)', async () => {
        const strip = await createOfflineTrackStrip(makeOfflineCtx(), {
            id: 'mixdown-track',
            name: 'Mixdown track',
            gain: 0.8,
            muted: true,
            pan: 0,
            devices: [],
        });

        expect(strip.postFaderGain.gain.value).toBe(0);
    });

    // The chain build names the track in every failure and every degraded-device
    // warning. Both used to be options nobody passed, so every message read
    // `Track "unknown track"` and no degraded device reached the export UI.
    // The name travels on the track it describes, so a caller cannot hand over a
    // track and forget to say which one it is.
    it('names the track and forwards the export warning channel to the chain build', async () => {
        const onWarning = vi.fn();

        await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 'lead-vox', name: 'Lead Vox', gain: 0.8, muted: false, pan: 0, devices: [] },
            { onWarning }
        );

        expect(mocks.buildDeviceChain.mock.calls[0]?.[4]).toMatchObject({
            trackName: 'Lead Vox',
            onWarning,
        });
    });

    // A strip the render never schedules contributes silence, so an
    // unrenderable device on it cannot make the file differ from the session.
    it('tells the chain build when the track contributes no audio to the render', async () => {
        await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 'muted', name: 'Muted', gain: 0.8, muted: true, pan: 0, devices: [] },
            { contributesAudio: false }
        );

        expect(mocks.buildDeviceChain.mock.calls[0]?.[4]).toMatchObject({ contributesAudio: false });
    });

    it('keeps the strip audible for an unmuted track', async () => {
        const strip = await createOfflineTrackStrip(makeOfflineCtx(), {
            id: 'unmuted-track',
            name: 'Unmuted track',
            gain: 0.8,
            muted: false,
            pan: 0,
            devices: [],
        });

        expect(strip.postFaderGain.gain.value).toBe(1);
        expect(strip.faderNode.gain.value).toBe(0.8);
    });

    it('applies panLawDb compensation on panLawGain and honors bypassPanLaw for freeze keepLive strips', async () => {
        const centeredMinus6 = await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 't1', name: 'T1', gain: 1, muted: false, pan: 0, devices: [] },
            { panLawDb: -6 }
        );
        expect(centeredMinus6.panLawGain.gain.value).toBeCloseTo(dbToGain(-3), 12);

        const centeredZeroDb = await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 't2', name: 'T2', gain: 1, muted: false, pan: 0, devices: [] },
            { panLawDb: 0 }
        );
        expect(centeredZeroDb.panLawGain.gain.value).toBeCloseTo(dbToGain(3), 12);

        const midLeftMinus45 = await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 't3', name: 'T3', gain: 1, muted: false, pan: -25, devices: [] },
            { panLawDb: -4.5 }
        );
        expect(midLeftMinus45.panLawGain.gain.value).toBeCloseTo(panLawCompensationGain(-0.5, -4.5), 12);

        const hardRightMinus6 = await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 't4', name: 'T4', gain: 1, muted: false, pan: 50, devices: [] },
            { panLawDb: -6 }
        );
        expect(hardRightMinus6.panLawGain.gain.value).toBe(1);

        const freezeKeepLive = await createOfflineTrackStrip(
            makeOfflineCtx(),
            { id: 't5', name: 'T5', gain: 1, muted: false, pan: 0, devices: [] },
            { panLawDb: -6, bypassPanLaw: true }
        );
        expect(freezeKeepLive.panLawGain.gain.value).toBe(1);
    });
});
