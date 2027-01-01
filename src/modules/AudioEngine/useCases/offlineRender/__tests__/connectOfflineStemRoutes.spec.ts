import { describe, expect, it, vi } from 'vitest';

import { type LatencyCompensationInput } from '../../latencyCompensation/compensation/LatencyCompensationInput';
import { connectOfflineStemRoutes } from '../connectOfflineStemRoutes';
import { type OfflineTrackStrip } from '../types';

type FakeGain = {
    gain: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

type FakeDelay = {
    delayTime: { value: number };
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function makeGain(value = 1): FakeGain {
    return { gain: { value }, connect: vi.fn(), disconnect: vi.fn() };
}

function makeFakeContext(sampleRate = 48_000) {
    const delays: FakeDelay[] = [];
    const destination = { id: 'destination' };
    const offlineCtx = {
        sampleRate,
        destination,
        createGain: vi.fn(() => makeGain(1)),
        createDelay: vi.fn(() => {
            const node: FakeDelay = { delayTime: { value: 0 }, connect: vi.fn(), disconnect: vi.fn() };
            delays.push(node);
            return node;
        }),
    } as unknown as OfflineAudioContext;
    return { offlineCtx, delays, destination };
}

function makeFakeStrip(trackId: string): {
    strip: OfflineTrackStrip;
    inputNode: FakeGain;
    preFaderTap: FakeGain;
    outputNode: FakeGain;
} {
    const inputNode = makeGain(1);
    const preFaderTap = makeGain(1);
    const outputNode = makeGain(1);
    const strip = {
        trackId,
        inputNode,
        preFaderTap,
        faderNode: makeGain(1),
        vcaGainNode: makeGain(1),
        postFaderGain: makeGain(1),
        panNode: {},
        panLawGain: makeGain(1),
        outputNode,
        deviceEntries: [],
    } as unknown as OfflineTrackStrip;
    return { strip, inputNode, preFaderTap, outputNode };
}

function emptyLatency(
    tracks: LatencyCompensationInput['tracks'] = [],
    deviceLatencyMs: ReadonlyMap<string, number> = new Map()
): LatencyCompensationInput {
    return {
        tracks,
        routes: [],
        deviceLatencyMs,
    };
}

describe('connectOfflineStemRoutes', () => {
    it('wires post-fader sends from outputNode and records send:<busId> automation param', () => {
        const { offlineCtx, delays } = makeFakeContext();
        const feeder = makeFakeStrip('guitar');
        const bus = makeFakeStrip('verb');

        const params = connectOfflineStemRoutes({
            offlineCtx,
            auxiliaryTracks: [
                { id: 'guitar', outputId: 'hw_out', sends: [{ busId: 'verb', level: 0.5, preFader: false }] },
            ],
            trackStripsById: new Map([
                ['guitar', feeder.strip],
                ['verb', bus.strip],
            ]),
            busTrackIds: new Set(['verb']),
            latency: emptyLatency(),
        });

        expect(delays).toHaveLength(0);
        expect(feeder.preFaderTap.connect).not.toHaveBeenCalled();
        const sendGain = feeder.outputNode.connect.mock.calls[0]?.[0] as FakeGain;
        expect(sendGain.gain.value).toBe(0.5);
        const sumLeaf = sendGain.connect.mock.calls[0]?.[0] as FakeGain;
        expect(sumLeaf.gain.value).toBe(1);
        expect(sumLeaf.connect).toHaveBeenCalledWith(bus.inputNode, 0, 0);
        expect(params.get('guitar')?.get('send:verb')).toBe(sendGain.gain);
    });

    it('wires pre-fader sends from preFaderTap and clamps send level into [0, 1]', () => {
        const { offlineCtx } = makeFakeContext();
        const feeder = makeFakeStrip('vocal');
        const bus = makeFakeStrip('cue');

        const params = connectOfflineStemRoutes({
            offlineCtx,
            auxiliaryTracks: [
                { id: 'vocal', outputId: 'hw_out', sends: [{ busId: 'cue', level: 1.5, preFader: true }] },
            ],
            trackStripsById: new Map([
                ['vocal', feeder.strip],
                ['cue', bus.strip],
            ]),
            busTrackIds: new Set(['cue']),
            latency: emptyLatency(),
        });

        expect(feeder.outputNode.connect).not.toHaveBeenCalled();
        const sendGain = feeder.preFaderTap.connect.mock.calls[0]?.[0] as FakeGain;
        expect(sendGain.gain.value).toBe(1);
        const sumLeaf = sendGain.connect.mock.calls[0]?.[0] as FakeGain;
        expect(sumLeaf.connect).toHaveBeenCalledWith(bus.inputNode, 0, 0);
        expect(params.get('vocal')?.get('send:cue')).toBe(sendGain.gain);
    });

    it('connects output-routed feeders into their target strip and never connects hw_out to destination', () => {
        const { offlineCtx, destination } = makeFakeContext();
        const kick = makeFakeStrip('kick');
        const snare = makeFakeStrip('snare');
        const drumsBus = makeFakeStrip('drums-bus');

        connectOfflineStemRoutes({
            offlineCtx,
            auxiliaryTracks: [
                { id: 'kick', outputId: 'drums-bus', sends: [] },
                { id: 'snare', outputId: 'hw_out', sends: [] },
            ],
            trackStripsById: new Map([
                ['kick', kick.strip],
                ['snare', snare.strip],
                ['drums-bus', drumsBus.strip],
            ]),
            busTrackIds: new Set(['drums-bus']),
            latency: emptyLatency(),
        });

        const kickLeaf = kick.outputNode.connect.mock.calls[0]?.[0] as FakeGain;
        expect(kickLeaf.connect).toHaveBeenCalledWith(drumsBus.inputNode, 0, 0);
        expect(snare.outputNode.connect).not.toHaveBeenCalled();
        expect(kickLeaf.connect).not.toHaveBeenCalledWith(destination, expect.anything(), expect.anything());
    });

    it('skips output routing for grouped pad ids and skips sends targeting non-bus tracks', () => {
        const { offlineCtx } = makeFakeContext();
        const pad = makeFakeStrip('pad-0');
        const other = makeFakeStrip('other');

        const params = connectOfflineStemRoutes({
            offlineCtx,
            auxiliaryTracks: [
                {
                    id: 'pad-0',
                    outputId: 'other',
                    sends: [{ busId: 'other', level: 0.5, preFader: false }],
                },
            ],
            trackStripsById: new Map([
                ['pad-0', pad.strip],
                ['other', other.strip],
            ]),
            busTrackIds: new Set(),
            groupedPadIds: new Set(['pad-0']),
            latency: emptyLatency(),
        });

        expect(pad.outputNode.connect).not.toHaveBeenCalled();
        expect(params.size).toBe(0);
    });

    it('inserts a DelayNode for asymmetric send and output route delays and none when delays are zero', () => {
        const sampleRate = 48_000;
        const { offlineCtx, delays } = makeFakeContext(sampleRate);
        const trackR = makeFakeStrip('track-r');
        const fastBus = makeFakeStrip('fast-bus');
        const slowBus = makeFakeStrip('slow-bus');
        const latency = emptyLatency(
            [
                {
                    id: 'track-r',
                    outputId: 'hw_out',
                    devices: [],
                    sends: [
                        { busId: 'fast-bus', level: 1, preFader: false },
                        { busId: 'slow-bus', level: 1, preFader: false },
                    ],
                },
                {
                    id: 'fast-bus',
                    outputId: 'hw_out',
                    devices: [],
                    sends: [],
                },
                {
                    id: 'slow-bus',
                    outputId: 'hw_out',
                    devices: [
                        {
                            id: 'slow-dev',
                            name: 'Slow Dev',
                            type: 'builtin-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    sends: [],
                },
            ],
            new Map([['slow-dev', 6]])
        );

        connectOfflineStemRoutes({
            offlineCtx,
            auxiliaryTracks: [
                {
                    id: 'track-r',
                    outputId: 'fast-bus',
                    sends: [
                        { busId: 'fast-bus', level: 0.8, preFader: false },
                        { busId: 'slow-bus', level: 0.8, preFader: false },
                    ],
                },
            ],
            trackStripsById: new Map([
                ['track-r', trackR.strip],
                ['fast-bus', fastBus.strip],
                ['slow-bus', slowBus.strip],
            ]),
            busTrackIds: new Set(['fast-bus', 'slow-bus']),
            latency,
        });

        // Output to fast-bus (6 ms = 288 frames) + send to fast-bus (6 ms = 288 frames);
        // send to slow-bus is 0 ms so it allocates no DelayNode.
        expect(delays).toHaveLength(2);
        expect(delays[0]!.delayTime.value).toBeCloseTo(288 / sampleRate, 10);
        expect(delays[1]!.delayTime.value).toBeCloseTo(288 / sampleRate, 10);

        const [outputTarget, fastSendGain, slowSendGain] = trackR.outputNode.connect.mock.calls.map(
            (call) => call[0] as FakeGain | FakeDelay
        );
        expect(outputTarget).toBe(delays[0]);
        const outputSumLeaf = delays[0]!.connect.mock.calls[0]?.[0] as FakeGain;
        expect(outputSumLeaf.connect).toHaveBeenCalledWith(fastBus.inputNode, 0, 0);

        expect((fastSendGain as FakeGain).gain.value).toBe(0.8);
        expect((fastSendGain as FakeGain).connect).toHaveBeenCalledWith(delays[1]);
        const fastSendSumLeaf = delays[1]!.connect.mock.calls[0]?.[0] as FakeGain;
        expect(fastSendSumLeaf.gain.value).toBe(1);
        expect(fastSendSumLeaf.connect).toHaveBeenCalledTimes(1);
        const fastBusTreeNode = fastSendSumLeaf.connect.mock.calls[0]?.[0] as FakeGain;
        expect(fastBusTreeNode.connect).toHaveBeenCalledWith(fastBus.inputNode, 0, 0);

        expect((slowSendGain as FakeGain).gain.value).toBe(0.8);
        const slowSendSumLeaf = (slowSendGain as FakeGain).connect.mock.calls[0]?.[0] as FakeGain;
        expect(slowSendSumLeaf.gain.value).toBe(1);
        expect(slowSendSumLeaf).not.toBe(delays[0]);
        expect(slowSendSumLeaf).not.toBe(delays[1]);
        expect(slowSendSumLeaf.connect).toHaveBeenCalledWith(slowBus.inputNode, 0, 0);
    });
});
