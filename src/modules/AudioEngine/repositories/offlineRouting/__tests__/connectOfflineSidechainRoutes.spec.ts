import { describe, expect, it, vi } from 'vitest';

import { connectOfflineSidechainRoutes } from '../connectOfflineSidechainRoutes';

function makeStrip(outputNode: AudioNode, preFaderTap?: AudioNode): { outputNode: AudioNode; preFaderTap?: AudioNode } {
    return preFaderTap ? { outputNode, preFaderTap } : { outputNode };
}

function makeDeviceEntry(inputNode: AudioNode) {
    return {
        deviceId: 'compressor-1',
        deviceType: 'builtin-sidechain-compressor',
        node: { inputNode, outputNode: inputNode, nodes: [inputNode] },
    };
}

describe('connectOfflineSidechainRoutes', () => {
    it('routes each exact target once even when device ids repeat across tracks', () => {
        const sourceConnect = vi.fn();
        const sourceNode = { connect: sourceConnect } as unknown as AudioNode;
        const targetNode = { numberOfInputs: 2 } as AudioNode;
        const otherTargetNode = { numberOfInputs: 2 } as AudioNode;
        const routeConnect = vi.fn();
        const otherRouteConnect = vi.fn();
        const routeGain = { gain: { value: 0 }, connect: routeConnect } as unknown as GainNode;
        const otherRouteGain = { gain: { value: 0 }, connect: otherRouteConnect } as unknown as GainNode;
        const createGain = vi.fn().mockReturnValueOnce(routeGain).mockReturnValueOnce(otherRouteGain);
        const keyDelay = { delayTime: { value: -1 }, connect: vi.fn() } as unknown as DelayNode;
        const otherKeyDelay = { delayTime: { value: -1 }, connect: vi.fn() } as unknown as DelayNode;
        const createDelay = vi.fn().mockReturnValueOnce(keyDelay).mockReturnValueOnce(otherKeyDelay);
        const connector = { connect: vi.fn() };
        const routes = [
            {
                sourceTrackId: 'kick',
                targetTrackId: 'bass',
                targetDeviceId: 'compressor-1',
                gain: 0.75,
            },
            {
                sourceTrackId: 'kick',
                targetTrackId: 'bass',
                targetDeviceId: 'compressor-1',
                gain: 1,
            },
            {
                sourceTrackId: 'kick',
                targetTrackId: 'other-bass',
                targetDeviceId: 'compressor-1',
                gain: 1,
            },
        ];

        connectOfflineSidechainRoutes({
            offlineCtx: { createGain, createDelay } as unknown as OfflineAudioContext,
            connector,
            routes,
            trackStripsById: new Map([['kick', makeStrip(sourceNode)]]),
            deviceEntriesByTrack: new Map([
                ['bass', [makeDeviceEntry(targetNode)]],
                ['other-bass', [makeDeviceEntry(otherTargetNode)]],
            ]),
            keyDelaySecFor: (route) => (route.targetTrackId === 'bass' ? 0.03 : 0),
        });

        expect(routeGain.gain.value).toBe(1);
        // FX-5 — the tap now feeds the alignment line, which feeds the route gain.
        expect(sourceConnect).toHaveBeenCalledWith(keyDelay);
        expect(sourceConnect).not.toHaveBeenCalledWith(routeGain);
        expect(keyDelay.connect).toHaveBeenCalledWith(routeGain);
        expect(routeConnect).not.toHaveBeenCalled();
        expect(otherRouteConnect).not.toHaveBeenCalled();
        expect(connector.connect).toHaveBeenCalledWith(routeGain, targetNode, 1);
        expect(connector.connect).toHaveBeenCalledWith(otherRouteGain, otherTargetNode, 1);
        expect(createGain).toHaveBeenCalledTimes(2);
        expect(createDelay).toHaveBeenCalledTimes(2);
    });

    it('sets each route own resolved key delay on its alignment line (FX-5)', () => {
        const sourceNode = { connect: vi.fn() } as unknown as AudioNode;
        const targetNode = { numberOfInputs: 2 } as AudioNode;
        const otherTargetNode = { numberOfInputs: 2 } as AudioNode;
        const makeGain = () => ({ gain: { value: 0 }, connect: vi.fn() }) as unknown as GainNode;
        const createGain = vi.fn(makeGain);
        const keyDelay = { delayTime: { value: -1 }, connect: vi.fn() } as unknown as DelayNode;
        const otherKeyDelay = { delayTime: { value: -1 }, connect: vi.fn() } as unknown as DelayNode;
        const createDelay = vi.fn().mockReturnValueOnce(keyDelay).mockReturnValueOnce(otherKeyDelay);
        const connector = { connect: vi.fn() };

        connectOfflineSidechainRoutes({
            offlineCtx: { createGain, createDelay } as unknown as OfflineAudioContext,
            connector,
            routes: [
                { sourceTrackId: 'kick', targetTrackId: 'bass', targetDeviceId: 'compressor-1' },
                { sourceTrackId: 'kick', targetTrackId: 'pad', targetDeviceId: 'compressor-1' },
            ],
            trackStripsById: new Map([['kick', makeStrip(sourceNode)]]),
            deviceEntriesByTrack: new Map([
                ['bass', [makeDeviceEntry(targetNode)]],
                ['pad', [makeDeviceEntry(otherTargetNode)]],
            ]),
            // A negative resolution is unrepresentable on a delay line and must
            // clamp rather than throw or pass through.
            keyDelaySecFor: (route) => (route.targetTrackId === 'bass' ? 0.03 : -0.5),
        });

        expect(keyDelay.delayTime.value).toBeCloseTo(0.03, 10);
        expect(otherKeyDelay.delayTime.value).toBe(0);
        expect(connector.connect).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['builtin-sidechain-compressor', 1],
        ['builtin-compressor', 2],
        ['gluten', 2],
    ] as const)(
        'ignores a %s target with %s inputs when its key endpoint is unavailable',
        (deviceType, numberOfInputs) => {
            const createGain = vi.fn();
            const createDelay = vi.fn();
            const connector = { connect: vi.fn() };
            const input = { numberOfInputs } as AudioNode;

            connectOfflineSidechainRoutes({
                offlineCtx: { createGain, createDelay } as unknown as OfflineAudioContext,
                connector,
                routes: [
                    {
                        sourceTrackId: 'kick',
                        targetTrackId: 'bass',
                        targetDeviceId: 'compressor-1',
                    },
                ],
                trackStripsById: new Map([['kick', makeStrip({} as AudioNode)]]),
                deviceEntriesByTrack: new Map([['bass', [{ ...makeDeviceEntry(input), deviceType }]]]),
                keyDelaySecFor: () => 0.03,
            });

            expect(createGain).not.toHaveBeenCalled();
            expect(createDelay).not.toHaveBeenCalled();
            expect(connector.connect).not.toHaveBeenCalled();
        }
    );

    it('taps preFaderTap for pre-fader routes and outputNode for post-fader routes', () => {
        const preConnect = vi.fn();
        const postConnect = vi.fn();
        const preFaderTap = { connect: preConnect } as unknown as AudioNode;
        const outputNode = { connect: postConnect } as unknown as AudioNode;
        const targetNode = { numberOfInputs: 2 } as AudioNode;
        const makeGain = () => ({ gain: { value: 0 }, connect: vi.fn() }) as unknown as GainNode;
        const createGain = vi.fn(makeGain);
        const preDelay = { delayTime: { value: -1 }, connect: vi.fn() } as unknown as DelayNode;
        const postDelay = { delayTime: { value: -1 }, connect: vi.fn() } as unknown as DelayNode;
        const createDelay = vi.fn().mockReturnValueOnce(preDelay).mockReturnValueOnce(postDelay);
        const connector = { connect: vi.fn() };

        connectOfflineSidechainRoutes({
            offlineCtx: { createGain, createDelay } as unknown as OfflineAudioContext,
            connector,
            routes: [
                {
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    targetDeviceId: 'comp-pre',
                    tap: 'pre-fader',
                },
                {
                    sourceTrackId: 'kick',
                    targetTrackId: 'pad',
                    targetDeviceId: 'comp-post',
                    tap: 'post-fader',
                },
            ],
            trackStripsById: new Map([['kick', makeStrip(outputNode, preFaderTap)]]),
            deviceEntriesByTrack: new Map([
                ['bass', [{ ...makeDeviceEntry(targetNode), deviceId: 'comp-pre' }]],
                ['pad', [{ ...makeDeviceEntry(targetNode), deviceId: 'comp-post' }]],
            ]),
            keyDelaySecFor: () => 0,
        });

        expect(preConnect).toHaveBeenCalledExactlyOnceWith(preDelay);
        expect(postConnect).toHaveBeenCalledExactlyOnceWith(postDelay);
    });

    it('skips a pre-fader route when source strip lacks preFaderTap', () => {
        const postConnect = vi.fn();
        const outputNode = { connect: postConnect } as unknown as AudioNode;
        const createGain = vi.fn();
        const createDelay = vi.fn();
        const connector = { connect: vi.fn() };
        const targetNode = { numberOfInputs: 2 } as AudioNode;

        connectOfflineSidechainRoutes({
            offlineCtx: { createGain, createDelay } as unknown as OfflineAudioContext,
            connector,
            routes: [
                {
                    sourceTrackId: 'kick',
                    targetTrackId: 'bass',
                    targetDeviceId: 'compressor-1',
                    tap: 'pre-fader',
                },
            ],
            trackStripsById: new Map([['kick', makeStrip(outputNode)]]),
            deviceEntriesByTrack: new Map([['bass', [makeDeviceEntry(targetNode)]]]),
            keyDelaySecFor: () => 0,
        });

        expect(postConnect).not.toHaveBeenCalled();
        expect(createGain).not.toHaveBeenCalled();
        expect(createDelay).not.toHaveBeenCalled();
        expect(connector.connect).not.toHaveBeenCalled();
    });
});
