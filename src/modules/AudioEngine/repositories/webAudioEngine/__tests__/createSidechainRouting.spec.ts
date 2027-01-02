import { describe, expect, it, vi } from 'vitest';

import { createSidechainRouting, type SidechainRoutingPorts } from '../createSidechainRouting';

import type { TrackChannelStrip } from '../../../models/AudioEngineState';

type FakeNode = {
    numberOfInputs: number;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

type FakeDelay = FakeNode & {
    maxDelay: number;
    delayTime: {
        value: number;
        cancelScheduledValues: ReturnType<typeof vi.fn>;
        setValueAtTime: ReturnType<typeof vi.fn>;
        linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    };
};

function createFakeNode(numberOfInputs = 1): FakeNode {
    return { numberOfInputs, connect: vi.fn(), disconnect: vi.fn() };
}

function createStrip(deviceNodes: unknown[] = []) {
    const preFaderTap = createFakeNode();
    const analyserNode = createFakeNode();
    return {
        preFaderTap,
        analyserNode,
        strip: { preFaderTap, analyserNode, deviceNodes } as unknown as TrackChannelStrip,
    };
}

function createFixture() {
    const gains: Array<FakeNode & { gain: { value: number } }> = [];
    const delays: FakeDelay[] = [];
    const context = {
        currentTime: 2,
        createGain: vi.fn(() => {
            const gain = { ...createFakeNode(), gain: { value: 0 } };
            gains.push(gain);
            return gain;
        }),
        createDelay: vi.fn((maxDelay: number) => {
            const delay: FakeDelay = {
                ...createFakeNode(),
                maxDelay,
                delayTime: {
                    value: 0.5,
                    cancelScheduledValues: vi.fn(),
                    setValueAtTime: vi.fn(),
                    linearRampToValueAtTime: vi.fn(),
                },
            };
            delays.push(delay);
            return delay;
        }),
    };
    const detectorInput = createFakeNode(2);
    const source = createStrip();
    const target = createStrip([
        { deviceId: 'eq', type: 'builtin-eq', inputNode: createFakeNode() },
        { deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: detectorInput },
    ]);
    const strips = new Map<string, TrackChannelStrip>([
        ['src', source.strip],
        ['dst', target.strip],
    ]);
    let fallback = false;
    const published: boolean[] = [];
    const ports: SidechainRoutingPorts = {
        readContext: () => context as unknown as AudioContext,
        isFallback: () => fallback,
        readTrackStrip: (trackId) => strips.get(trackId),
        mutateRuntimeGraph: (mutation) => {
            published.push(mutation());
        },
    };
    return {
        routing: createSidechainRouting(ports),
        context,
        gains,
        delays,
        detectorInput,
        sourceTap: source.preFaderTap,
        sourcePostFaderTap: source.analyserNode,
        strips,
        published,
        setFallback: (value: boolean) => {
            fallback = value;
        },
    };
}

describe('createSidechainRouting', () => {
    it('wires the default pre-fader tap through a zeroed key alignment line into the detector input', () => {
        const { routing, gains, delays, detectorInput, sourceTap, published } = createFixture();

        routing.wireRoute('src', 'dst', 'sc');

        const [delay] = delays;
        const [gain] = gains;
        expect(delay?.maxDelay).toBe(1);
        expect(delay?.delayTime.value).toBe(0);
        expect(gain?.gain.value).toBe(1);
        expect(sourceTap.connect).toHaveBeenCalledExactlyOnceWith(delay);
        expect(delay?.connect).toHaveBeenCalledExactlyOnceWith(gain);
        expect(gain?.connect).toHaveBeenCalledExactlyOnceWith(detectorInput, 0, 1);
        expect(routing.connectionCount()).toBe(1);
        expect(published).toEqual([true]);
    });

    it('publishes no change for a route already wired or a target that is not a sidechain compressor', () => {
        const { routing, gains, published } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');

        routing.wireRoute('src', 'dst', 'sc');
        routing.wireRoute('src', 'dst', 'eq');
        routing.wireRoute('src', 'missing', 'sc');

        expect(gains).toHaveLength(1);
        expect(published).toEqual([true, false, false, false]);
    });

    it('holds a route requested on the fallback graph and replays it on the next wire', () => {
        const { routing, gains, strips, published, setFallback } = createFixture();
        const later = createStrip([
            { deviceId: 'sc2', type: 'builtin-sidechain-compressor', inputNode: createFakeNode(2) },
        ]);
        setFallback(true);

        routing.wireRoute('src', 'later', 'sc2');

        expect(gains).toHaveLength(0);
        expect(published).toEqual([]);
        expect(routing.pendingRoutes.get('src→sc2')).toEqual({
            sourceTrackId: 'src',
            targetTrackId: 'later',
            targetDeviceId: 'sc2',
            tap: 'pre-fader',
        });

        setFallback(false);
        strips.set('later', later.strip);
        routing.wireRoute('src', 'dst', 'sc');

        expect(routing.pendingRoutes.size).toBe(0);
        expect(routing.connectionCount()).toBe(2);
        expect(published).toEqual([true]);
    });

    it('holds a stock route until graph reconciliation offers its two-input endpoint', () => {
        const { routing, gains, delays, detectorInput, sourceTap, strips } = createFixture();
        detectorInput.numberOfInputs = 1;

        routing.wireRoute('src', 'dst', 'sc');

        expect(gains).toHaveLength(0);
        expect(sourceTap.connect).not.toHaveBeenCalled();
        expect(routing.pendingRoutes.get('src→sc')).toEqual({
            sourceTrackId: 'src',
            targetTrackId: 'dst',
            targetDeviceId: 'sc',
            tap: 'pre-fader',
        });

        const readyInput = createFakeNode(2);
        const readyTarget = createStrip([
            { deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: readyInput },
        ]);
        strips.set('dst', readyTarget.strip);
        routing.reconnectTrack('dst', readyTarget.strip);

        expect(routing.pendingRoutes.size).toBe(0);
        expect(routing.connectionCount()).toBe(1);
        expect(sourceTap.connect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(delays[0]?.connect).toHaveBeenCalledExactlyOnceWith(gains[0]);
        expect(gains[0]?.connect).toHaveBeenCalledExactlyOnceWith(readyInput, 0, 1);
    });

    it.each(['builtin-compressor', 'gluten'])('rejects an unadmitted two-input %s endpoint', (deviceType) => {
        const { routing, gains, strips } = createFixture();
        const target = createStrip([{ deviceId: 'sc', type: deviceType, inputNode: createFakeNode(2) }]);
        strips.set('dst', target.strip);

        routing.wireRoute('src', 'dst', 'sc');
        routing.reconnectTrack('dst', target.strip);

        expect(gains).toHaveLength(0);
        expect(routing.pendingRoutes.size).toBe(0);
        expect(routing.connectionCount()).toBe(0);
    });

    it.each([
        [-0.25, 0],
        [0.03, 0.03],
        [3, 1],
    ] as const)('starts a delayed key at its resolved %s-second alignment clamped to %s', (resolved, expected) => {
        const { routing, delays, detectorInput, strips } = createFixture();
        detectorInput.numberOfInputs = 1;
        routing.wireRoute('src', 'dst', 'sc');
        const resolver = vi.fn(() => resolved);
        routing.refreshAlignment(resolver);
        const target = createStrip([
            { deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: createFakeNode(2) },
        ]);
        strips.set('dst', target.strip);

        routing.reconnectTrack('dst', target.strip);
        routing.refreshAlignment(resolver);

        expect(resolver).toHaveBeenCalledWith({ sourceTrackId: 'src', targetTrackId: 'dst', targetDeviceId: 'sc' });
        expect(delays[0]?.delayTime.value).toBe(expected);
        expect(delays[0]?.delayTime.linearRampToValueAtTime).not.toHaveBeenCalled();
    });

    it('retires a replaced detector and keeps its intent until the new endpoint is ready', () => {
        const { routing, gains, delays, sourceTap, strips, published } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        routing.refreshAlignment(() => 0.03);
        const placeholder = createStrip([
            { deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: createFakeNode() },
        ]);
        strips.set('dst', placeholder.strip);

        routing.reconnectTrack('dst', placeholder.strip);

        expect(sourceTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(delays[0]?.disconnect).toHaveBeenCalledTimes(1);
        expect(gains[0]?.disconnect).toHaveBeenCalledTimes(1);
        expect(routing.connectionCount()).toBe(0);
        expect(routing.pendingRoutes.has('src→sc')).toBe(true);

        const input = createFakeNode(2);
        const ready = createStrip([{ deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: input }]);
        strips.set('dst', ready.strip);
        routing.reconnectTrack('dst', ready.strip);
        routing.reconnectTrack('dst', ready.strip);

        expect(gains).toHaveLength(2);
        expect(gains[1]?.connect).toHaveBeenCalledExactlyOnceWith(input, 0, 1);
        expect(delays[1]?.delayTime.value).toBe(0.03);
        expect(routing.connectionCount()).toBe(1);
        expect(routing.pendingRoutes.size).toBe(0);
        expect(published).toEqual([true]);
    });

    it('materializes a queued key when its source strip becomes available', () => {
        const { routing, gains, delays, strips } = createFixture();
        strips.delete('src');
        routing.wireRoute('src', 'dst', 'sc');
        expect(routing.pendingRoutes.has('src→sc')).toBe(true);
        const source = createStrip();
        strips.set('src', source.strip);

        routing.reconnectTrack('src', source.strip);

        expect(source.preFaderTap.connect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(source.analyserNode.connect).not.toHaveBeenCalled();
        expect(gains).toHaveLength(1);
        expect(routing.connectionCount()).toBe(1);
        expect(routing.pendingRoutes.size).toBe(0);
    });

    it.each(['resolver', 'source', 'delay', 'target'] as const)(
        'cleans a failed %s reattachment and preserves intent for the next graph reconciliation',
        (failure) => {
            const { routing, context, gains, delays, sourceTap, strips } = createFixture();
            routing.wireRoute('src', 'dst', 'sc');
            const resolver = vi.fn(() => 0.125);
            routing.refreshAlignment(resolver);
            const input = createFakeNode(2);
            const target = createStrip([{ deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: input }]);
            strips.set('dst', target.strip);
            const fault = new Error(`${failure} reattachment failed`);
            const reject = () => {
                throw fault;
            };
            const createGain = context.createGain.getMockImplementation();
            const createDelay = context.createDelay.getMockImplementation();
            if (!createGain || !createDelay) {
                throw new Error('Expected the fixture node factories');
            }

            if (failure === 'resolver') {
                resolver.mockImplementationOnce(reject);
            } else if (failure === 'source') {
                sourceTap.connect.mockImplementationOnce(reject);
            } else if (failure === 'delay') {
                context.createDelay.mockImplementationOnce((maximum) => {
                    const delay = createDelay(maximum);
                    delay.connect.mockImplementationOnce(reject);
                    return delay;
                });
            } else {
                context.createGain.mockImplementationOnce(() => {
                    const gain = createGain();
                    gain.connect.mockImplementationOnce(reject);
                    return gain;
                });
            }

            expect(() => routing.reconnectTrack('dst', target.strip)).toThrow(fault);

            expect(gains[0]?.disconnect).toHaveBeenCalledTimes(1);
            expect(routing.connectionCount()).toBe(0);
            expect(routing.pendingRoutes.get('src→sc')).toEqual({
                sourceTrackId: 'src',
                targetTrackId: 'dst',
                targetDeviceId: 'sc',
                tap: 'pre-fader',
            });

            const attemptedEdges = failure === 'resolver' ? 0 : 1;
            expect(gains).toHaveLength(1 + attemptedEdges);
            expect(delays).toHaveLength(1 + attemptedEdges);
            expect(sourceTap.disconnect.mock.calls).toEqual(delays.map((delay) => [delay]));
            for (const delay of delays) {
                expect(delay.disconnect).toHaveBeenCalledTimes(1);
            }
            for (const gain of gains) {
                expect(gain.disconnect).toHaveBeenCalledTimes(1);
            }

            routing.reconnectTrack('dst', target.strip);
            routing.reconnectTrack('dst', target.strip);

            expect(gains.at(-1)?.connect).toHaveBeenCalledExactlyOnceWith(input, 0, 1);
            expect(delays.at(-1)?.delayTime.value).toBe(0.125);
            expect(routing.pendingRoutes.size).toBe(0);
            expect(routing.connectionCount()).toBe(1);
        }
    );

    it('retains a fallback route whose target is still absent when another route replays the queue', () => {
        const { routing, gains, strips, setFallback } = createFixture();
        setFallback(true);
        routing.wireRoute('src', 'later', 'sc2');
        setFallback(false);

        routing.wireRoute('src', 'dst', 'sc');

        expect(routing.pendingRoutes.get('src→sc2')).toEqual({
            sourceTrackId: 'src',
            targetTrackId: 'later',
            targetDeviceId: 'sc2',
            tap: 'pre-fader',
        });
        expect(routing.connectionCount()).toBe(1);

        const readyInput = createFakeNode(2);
        const later = createStrip([{ deviceId: 'sc2', type: 'builtin-sidechain-compressor', inputNode: readyInput }]);
        strips.set('later', later.strip);
        routing.reconnectTrack('later', later.strip);

        expect(routing.pendingRoutes.size).toBe(0);
        expect(routing.connectionCount()).toBe(2);
        expect(gains[1]?.connect).toHaveBeenCalledExactlyOnceWith(readyInput, 0, 1);
    });

    it.each(['unwire', 'remove target', 'reset'] as const)(
        'keeps a delayed endpoint detached after %s cancels its route',
        (cancellation) => {
            const { routing, gains, detectorInput, sourceTap, strips } = createFixture();
            detectorInput.numberOfInputs = 1;
            routing.wireRoute('src', 'dst', 'sc');
            expect(routing.pendingRoutes.has('src→sc')).toBe(true);

            if (cancellation === 'unwire') {
                routing.unwireRoute('src', 'sc');
            } else if (cancellation === 'remove target') {
                routing.forgetPendingRoutesOf('dst', new Set(['sc']));
                routing.removeConnectionsOf('dst', new Set(['sc']));
            } else {
                for (const effect of routing.resetEffects()) {
                    effect();
                }
                routing.clear();
            }

            const readyInput = createFakeNode(2);
            const readyTarget = createStrip([
                { deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: readyInput },
            ]);
            strips.set('dst', readyTarget.strip);
            routing.reconnectTrack('dst', readyTarget.strip);

            expect(routing.pendingRoutes.size).toBe(0);
            expect(routing.connectionCount()).toBe(0);
            expect(gains).toHaveLength(0);
            expect(sourceTap.connect).not.toHaveBeenCalled();
        }
    );

    it('unwiring disconnects every edge of the live route and cancels a queued one', () => {
        const { routing, gains, delays, sourceTap, published, setFallback } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        setFallback(true);
        routing.wireRoute('src', 'other', 'sc');
        setFallback(false);

        routing.unwireRoute('src', 'sc');
        routing.unwireRoute('src', 'sc');

        expect(sourceTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(delays[0]?.disconnect).toHaveBeenCalledTimes(1);
        expect(gains[0]?.disconnect).toHaveBeenCalledTimes(1);
        expect(routing.connectionCount()).toBe(0);
        expect(routing.pendingRoutes.size).toBe(0);
        expect(published).toEqual([true, true, false]);
    });

    it('glides a changed key alignment once, clamped to the line ceiling', () => {
        const { routing, delays } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        const resolver = vi.fn(() => 3);

        routing.refreshAlignment(resolver);
        routing.refreshAlignment(resolver);

        const param = delays[0]?.delayTime;
        expect(resolver).toHaveBeenCalledWith({ sourceTrackId: 'src', targetTrackId: 'dst', targetDeviceId: 'sc' });
        expect(param?.cancelScheduledValues).toHaveBeenCalledExactlyOnceWith(2);
        expect(param?.setValueAtTime).toHaveBeenCalledExactlyOnceWith(0, 2);
        expect(param?.linearRampToValueAtTime).toHaveBeenCalledExactlyOnceWith(1, 2.01);
    });

    it('resolves no alignment on the fallback graph', () => {
        const { routing, setFallback } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        setFallback(true);
        const resolver = vi.fn(() => 0.1);

        routing.refreshAlignment(resolver);

        expect(resolver).not.toHaveBeenCalled();
    });

    it('re-attaches the key of a rebuilt source strip to its alignment line', () => {
        const { routing, delays, sourceTap } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        const rebuilt = createStrip();

        routing.reconnectTrack('src', rebuilt.strip);

        expect(sourceTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(rebuilt.preFaderTap.connect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(rebuilt.analyserNode.connect).not.toHaveBeenCalled();
    });

    it('sweeps live and queued routes of a removed strip', () => {
        const { routing, setFallback } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        setFallback(true);
        routing.wireRoute('a', 'b', 'removed-device');
        routing.wireRoute('a', 'b', 'kept');
        setFallback(false);

        routing.forgetPendingRoutesOf('elsewhere', new Set(['removed-device']));
        routing.removeConnectionsOf('elsewhere', new Set(['sc']));

        expect(Array.from(routing.pendingRoutes.keys())).toEqual(['a→kept']);
        expect(routing.connectionCount()).toBe(0);
    });

    it('forgets queued routes sourced from or targeting the removed track and keeps an unrelated one', () => {
        const { routing, setFallback } = createFixture();
        setFallback(true);
        routing.wireRoute('gone', 'b', 'd1');
        routing.wireRoute('a', 'gone', 'd2');
        routing.wireRoute('a', 'b', 'd3');

        routing.forgetPendingRoutesOf('gone', new Set());

        expect(Array.from(routing.pendingRoutes.keys())).toEqual(['a→d3']);
    });

    it('removes a live route sourced from the removed track', () => {
        const { routing, gains, delays, sourceTap } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');

        routing.removeConnectionsOf('src', new Set());

        expect(routing.connectionCount()).toBe(0);
        expect(sourceTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(gains[0]?.disconnect).toHaveBeenCalledTimes(1);
    });

    it('re-attaches only the keys the rebuilt track feeds', () => {
        const { routing, delays, sourceTap, strips } = createFixture();
        const other = createStrip();
        strips.set('src2', other.strip);
        routing.wireRoute('src', 'dst', 'sc');
        routing.wireRoute('src2', 'dst', 'sc');
        const rebuilt = createStrip();

        routing.reconnectTrack('src', rebuilt.strip);

        expect(sourceTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(rebuilt.preFaderTap.connect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(other.preFaderTap.disconnect).not.toHaveBeenCalled();
        expect(other.analyserNode.disconnect).not.toHaveBeenCalled();
    });

    it('returns three disconnect effects per live route and clears both maps', () => {
        const { routing, gains, delays, setFallback } = createFixture();
        routing.wireRoute('src', 'dst', 'sc');
        setFallback(true);
        routing.wireRoute('a', 'b', 'c');

        const effects = routing.resetEffects();
        for (const effect of effects) {
            effect();
        }
        routing.clear();

        expect(effects).toHaveLength(3);
        expect(delays[0]?.disconnect).toHaveBeenCalledTimes(1);
        expect(gains[0]?.disconnect).toHaveBeenCalledTimes(1);
        expect(routing.connectionCount()).toBe(0);
        expect(routing.pendingRoutes.size).toBe(0);
    });

    it('wires post-fader routes from analyserNode and switches live between pre-fader and post-fader', () => {
        const { routing, gains, delays, detectorInput, sourceTap, sourcePostFaderTap } = createFixture();

        routing.wireRoute('src', 'dst', 'sc', 'post-fader');
        expect(sourcePostFaderTap.connect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(sourceTap.connect).not.toHaveBeenCalled();
        expect(gains[0]?.connect).toHaveBeenCalledExactlyOnceWith(detectorInput, 0, 1);

        routing.wireRoute('src', 'dst', 'sc', 'pre-fader');
        expect(sourcePostFaderTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(sourceTap.connect).toHaveBeenCalledExactlyOnceWith(delays[1]);
        expect(routing.connectionCount()).toBe(1);
    });

    it('preserves post-fader tap when reconnecting a rebuilt target strip', () => {
        const { routing, delays, sourceTap, sourcePostFaderTap, strips } = createFixture();
        routing.wireRoute('src', 'dst', 'sc', 'post-fader');
        const rebuiltInput = createFakeNode(2);
        const rebuiltTarget = createStrip([
            { deviceId: 'sc', type: 'builtin-sidechain-compressor', inputNode: rebuiltInput },
        ]);
        strips.set('dst', rebuiltTarget.strip);

        routing.reconnectTrack('dst', rebuiltTarget.strip);

        expect(sourcePostFaderTap.disconnect).toHaveBeenCalledExactlyOnceWith(delays[0]);
        expect(sourcePostFaderTap.connect).toHaveBeenCalledWith(delays[1]);
        expect(sourceTap.connect).not.toHaveBeenCalled();
    });
});
