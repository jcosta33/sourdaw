import { describe, expect, it, vi } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';

import { connectOfflineRouteWithDelay } from '../connectOfflineRouteWithDelay';
import { connectOfflineSubgraphRoutes } from '../connectOfflineSubgraphRoutes';

import type { OfflineAdjustmentBus } from '../createOfflineAdjustmentBusChain';
import type { OfflineTrackStrip } from '../types';

type FakeParam = { value: number };
type FakeNode = {
    kind: string;
    gain?: FakeParam;
    delayTime?: FakeParam;
    maxDelayTime?: number;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function fakeNode(kind: string, maxDelayTime?: number): FakeNode {
    const node: FakeNode = { kind, connect: vi.fn(), disconnect: vi.fn() };
    if (kind === 'gain') {
        node.gain = { value: 1 };
    }
    if (kind === 'delay') {
        node.maxDelayTime = maxDelayTime ?? 1;
        node.delayTime = { value: 0 };
    }
    return node;
}

function fakeOfflineCtx(sampleRate = 48_000) {
    const delays: FakeNode[] = [];
    const destination = fakeNode('destination');
    const context = {
        sampleRate,
        destination,
        createDelay: vi.fn((maxDelayTime = 1) => {
            const delay = fakeNode('delay', maxDelayTime);
            delays.push(delay);
            return delay;
        }),
        createGain: vi.fn(() => fakeNode('gain')),
        createChannelMerger: vi.fn(() => fakeNode('merger')),
    };
    return { context, delays, destination };
}

function makeTrack(params: {
    id: string;
    outputId?: string;
    devices?: Array<{ id: string; type: string; bypassed?: boolean }>;
    sends?: Array<{ busId: string; level?: number; preFader?: boolean }>;
}): Track {
    return {
        id: params.id,
        name: params.id,
        kind: params.id.includes('bus') ? 'bus' : 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#fff',
        clips: [],
        devices: (params.devices ?? []).map((device) => ({
            id: device.id,
            name: device.id,
            type: device.type,
            bypassed: device.bypassed ?? false,
            parameterValues: {},
        })),
        sends: (params.sends ?? []).map((send) => ({
            busId: send.busId,
            level: send.level ?? 1,
            preFader: send.preFader ?? false,
        })),
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'off',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: params.outputId ?? 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt',
        alternatives: [{ id: 'alt', name: 'Alternative', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function resolvesTo(source: FakeNode, target: FakeNode): boolean {
    const queue: FakeNode[] = [source];
    const seen = new Set<FakeNode>();
    while (queue.length > 0) {
        const current = queue.pop()!;
        if (current === target) {
            return true;
        }
        if (seen.has(current)) {
            continue;
        }
        seen.add(current);
        for (const call of current.connect.mock.calls) {
            const next = call[0] as FakeNode | undefined;
            if (next && typeof next === 'object' && 'connect' in next) {
                queue.push(next);
            }
        }
    }
    return false;
}

describe('connectOfflineRouteWithDelay', () => {
    it('connects directly without allocating a DelayNode at zero delay', () => {
        const { context, delays, destination } = fakeOfflineCtx();
        const source = fakeNode('source');

        const inserted = connectOfflineRouteWithDelay({
            context: context as unknown as OfflineAudioContext,
            source: source as unknown as AudioNode,
            destination: destination as unknown as AudioNode,
            delaySeconds: 0,
        });

        expect(inserted).toBeUndefined();
        expect(context.createDelay).not.toHaveBeenCalled();
        expect(delays).toHaveLength(0);
        expect(resolvesTo(source, destination)).toBe(true);
    });

    it('inserts a DelayNode sized to at least 1 s when delaySeconds > 0', () => {
        const { context, delays, destination } = fakeOfflineCtx();
        const source = fakeNode('source');

        const inserted = connectOfflineRouteWithDelay({
            context: context as unknown as OfflineAudioContext,
            source: source as unknown as AudioNode,
            destination: destination as unknown as AudioNode,
            delaySeconds: 288 / 48_000,
        });

        expect(inserted).toBeDefined();
        expect(delays).toHaveLength(1);
        expect(delays[0]!.maxDelayTime).toBe(1);
        expect(delays[0]!.delayTime!.value).toBe(288 / 48_000);
        expect(source.connect).toHaveBeenCalledWith(delays[0]);
        expect(resolvesTo(delays[0]!, destination)).toBe(true);
    });
});

describe('connectOfflineSubgraphRoutes', () => {
    it('delays target direct output when bouncing with sends, and skips it when targetMixer is keepLive', () => {
        const trackR = makeTrack({ id: 'track-r', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] });
        const fxBus = makeTrack({
            id: 'fx-bus',
            outputId: 'hw_out',
            devices: [{ id: 'bus-comp', type: 'builtin-compressor' }],
        });
        const latency = {
            tracks: [trackR, fxBus],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };

        // Bounce (keepLiveTargetMixer: false) inserts 288-frame delay on track-r output.
        const bounceCtx = fakeOfflineCtx(48_000);
        const bounceStrips = new Map<string, OfflineTrackStrip>([
            [
                'track-r',
                {
                    inputNode: fakeNode('r-in'),
                    preFaderTap: fakeNode('r-pre'),
                    outputNode: fakeNode('r-out'),
                } as unknown as OfflineTrackStrip,
            ],
            [
                'fx-bus',
                {
                    inputNode: fakeNode('b-in'),
                    preFaderTap: fakeNode('b-pre'),
                    outputNode: fakeNode('b-out'),
                } as unknown as OfflineTrackStrip,
            ],
        ]);
        connectOfflineSubgraphRoutes({
            offlineCtx: bounceCtx.context as unknown as OfflineAudioContext,
            renderTracks: [trackR, fxBus],
            trackStripsById: bounceStrips,
            adjustmentBusesByTrackId: new Map(),
            targetTrackId: 'track-r',
            printTrackIds: ['fx-bus'],
            includeSends: true,
            keepLiveTargetMixer: false,
            latency,
        });
        expect(bounceCtx.delays).toHaveLength(1);
        expect(bounceCtx.delays[0]!.delayTime!.value).toBe(288 / 48_000);

        // Freeze (keepLiveTargetMixer: true) adds no output route delay on target track.
        const freezeCtx = fakeOfflineCtx(48_000);
        const freezeStrips = new Map<string, OfflineTrackStrip>([
            [
                'track-r',
                {
                    inputNode: fakeNode('r-in'),
                    preFaderTap: fakeNode('r-pre'),
                    outputNode: fakeNode('r-out'),
                } as unknown as OfflineTrackStrip,
            ],
            [
                'fx-bus',
                {
                    inputNode: fakeNode('b-in'),
                    preFaderTap: fakeNode('b-pre'),
                    outputNode: fakeNode('b-out'),
                } as unknown as OfflineTrackStrip,
            ],
        ]);
        connectOfflineSubgraphRoutes({
            offlineCtx: freezeCtx.context as unknown as OfflineAudioContext,
            renderTracks: [trackR, fxBus],
            trackStripsById: freezeStrips,
            adjustmentBusesByTrackId: new Map(),
            targetTrackId: 'track-r',
            printTrackIds: ['fx-bus'],
            includeSends: true,
            keepLiveTargetMixer: true,
            latency,
        });
        expect(freezeCtx.delays).toHaveLength(0);
    });

    it('chains adjustment buses into the output route DelayNode without doubling the signal', () => {
        const trackR = makeTrack({ id: 'track-r', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] });
        const fxBus = makeTrack({
            id: 'fx-bus',
            outputId: 'hw_out',
            devices: [{ id: 'bus-comp', type: 'builtin-compressor' }],
        });
        const latency = {
            tracks: [trackR, fxBus],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };
        const { context, delays, destination } = fakeOfflineCtx(48_000);
        const rOut = fakeNode('r-out');
        const busInput = fakeNode('adj-in');
        const busOutput = fakeNode('adj-out');
        const strips = new Map<string, OfflineTrackStrip>([
            [
                'track-r',
                {
                    inputNode: fakeNode('r-in'),
                    preFaderTap: fakeNode('r-pre'),
                    outputNode: rOut,
                } as unknown as OfflineTrackStrip,
            ],
            [
                'fx-bus',
                {
                    inputNode: fakeNode('b-in'),
                    preFaderTap: fakeNode('b-pre'),
                    outputNode: fakeNode('b-out'),
                } as unknown as OfflineTrackStrip,
            ],
        ]);
        const adjustmentBuses = new Map<string, OfflineAdjustmentBus[]>([
            ['track-r', [{ inputNode: busInput, outputNode: busOutput } as unknown as OfflineAdjustmentBus]],
        ]);

        connectOfflineSubgraphRoutes({
            offlineCtx: context as unknown as OfflineAudioContext,
            renderTracks: [trackR, fxBus],
            trackStripsById: strips,
            adjustmentBusesByTrackId: adjustmentBuses,
            targetTrackId: 'track-r',
            printTrackIds: ['fx-bus'],
            includeSends: true,
            keepLiveTargetMixer: false,
            latency,
        });

        expect(delays).toHaveLength(1);
        expect(resolvesTo(rOut, busInput)).toBe(true);
        expect(resolvesTo(busOutput, delays[0]!)).toBe(true);
        expect(resolvesTo(delays[0]!, destination)).toBe(true);
        expect(rOut.connect).not.toHaveBeenCalledWith(destination);
        expect(rOut.connect).not.toHaveBeenCalledWith(delays[0]);
    });

    it('skips output route delay on target track when includeSends is false and printTrackIds is empty', () => {
        const trackR = makeTrack({ id: 'track-r', outputId: 'hw_out', sends: [{ busId: 'fx-bus' }] });
        const fxBus = makeTrack({
            id: 'fx-bus',
            outputId: 'hw_out',
            devices: [{ id: 'bus-comp', type: 'builtin-compressor' }],
        });
        const latency = {
            tracks: [trackR, fxBus],
            routes: [],
            deviceLatencyMs: new Map([['bus-comp', 6]]),
        };
        const { context, delays } = fakeOfflineCtx(48_000);
        const strips = new Map<string, OfflineTrackStrip>([
            [
                'track-r',
                {
                    inputNode: fakeNode('r-in'),
                    preFaderTap: fakeNode('r-pre'),
                    outputNode: fakeNode('r-out'),
                } as unknown as OfflineTrackStrip,
            ],
            [
                'fx-bus',
                {
                    inputNode: fakeNode('b-in'),
                    preFaderTap: fakeNode('b-pre'),
                    outputNode: fakeNode('b-out'),
                } as unknown as OfflineTrackStrip,
            ],
        ]);

        connectOfflineSubgraphRoutes({
            offlineCtx: context as unknown as OfflineAudioContext,
            renderTracks: [trackR, fxBus],
            trackStripsById: strips,
            adjustmentBusesByTrackId: new Map(),
            targetTrackId: 'track-r',
            printTrackIds: [],
            includeSends: false,
            keepLiveTargetMixer: false,
            latency,
        });

        expect(delays).toHaveLength(0);
    });
});
