import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    ROUTE_DELAY_CROSSFADE_SECONDS,
    ROUTE_DELAY_CROSSFADE_TEARDOWN_MARGIN_SECONDS,
    ROUTE_DELAY_MIN_MAX_SECONDS,
    RouteDelayDestinationError,
    RouteDelaySlot,
} from '../routeDelaySlot';

type FakeParam = {
    value: number;
    cancelScheduledValues: ReturnType<typeof vi.fn>;
    setValueAtTime: ReturnType<typeof vi.fn>;
    linearRampToValueAtTime: ReturnType<typeof vi.fn>;
};

type FakeNode = {
    kind: string;
    gain?: FakeParam;
    delayTime?: FakeParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function createFakeParam(initial: number): FakeParam {
    const param: FakeParam = {
        value: initial,
        cancelScheduledValues: vi.fn(),
        setValueAtTime: vi.fn((next: number) => {
            param.value = next;
        }),
        linearRampToValueAtTime: vi.fn(),
    };
    return param;
}

function createFakeNode(kind: string): FakeNode {
    const node: FakeNode = {
        kind,
        connect: vi.fn(),
        disconnect: vi.fn(),
    };
    if (kind === 'gain') {
        node.gain = createFakeParam(1);
    }
    if (kind === 'delay') {
        node.delayTime = createFakeParam(0);
    }
    return node;
}

function createFakeContext() {
    const delays: FakeNode[] = [];
    const gains: FakeNode[] = [];
    const context = {
        currentTime: 2,
        sampleRate: 48_000,
        createDelay: vi.fn((_maxDelayTime = 1) => {
            const delay = createFakeNode('delay');
            delays.push(delay);
            return delay;
        }),
        createGain: vi.fn(() => {
            const gain = createFakeNode('gain');
            gains.push(gain);
            return gain;
        }),
    };
    return { context, delays, gains };
}

afterEach(() => {
    vi.useRealTimers();
});

describe('RouteDelaySlot', () => {
    it('wires source directly to destination at zero delay without allocating DelayNode or GainNode', () => {
        const { context, delays, gains } = createFakeContext();
        const source = createFakeNode('source');
        const destination = createFakeNode('dest');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destination as unknown as AudioNode,
        });
        slot.setDelay(0, { crossfade: false });

        expect(source.connect).toHaveBeenCalledExactlyOnceWith(destination);
        expect(context.createDelay).not.toHaveBeenCalled();
        expect(context.createGain).not.toHaveBeenCalled();
        expect(delays).toHaveLength(0);
        expect(gains).toHaveLength(0);
        expect(slot.getDelaySeconds()).toBe(0);
    });

    it('applies delay immediately while stopped and reuses an existing DelayNode within capacity', () => {
        const { context, delays, gains } = createFakeContext();
        const source = createFakeNode('source');
        const destination = createFakeNode('dest');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destination as unknown as AudioNode,
        });
        slot.setDelay(0.006, { crossfade: false });

        expect(delays).toHaveLength(1);
        expect(gains).toHaveLength(1);
        expect(context.createDelay).toHaveBeenCalledWith(ROUTE_DELAY_MIN_MAX_SECONDS);
        expect(delays[0]!.delayTime!.value).toBe(0.006);
        expect(source.connect).toHaveBeenCalledWith(delays[0]);
        expect(source.disconnect).toHaveBeenCalledWith(destination);
        expect(delays[0]!.connect).toHaveBeenCalledWith(gains[0]);
        expect(gains[0]!.connect).toHaveBeenCalledWith(destination);

        // Update within tracked capacity reuses the same DelayNode (without relying on non-standard DelayNode.maxDelayTime).
        slot.setDelay(0.02, { crossfade: false });
        expect(delays).toHaveLength(1);
        expect(delays[0]!.delayTime!.setValueAtTime).toHaveBeenCalledWith(0.02, 2);
        expect(delays[0]!.delayTime!.value).toBe(0.02);

        // Exceeding tracked capacity allocates a new DelayNode sized to the larger delay.
        slot.setDelay(1.5, { crossfade: false });
        expect(delays).toHaveLength(2);
        expect(context.createDelay).toHaveBeenLastCalledWith(1.5);
        expect(delays[0]!.disconnect).toHaveBeenCalled();
        expect(delays[1]!.delayTime!.value).toBe(1.5);

        // Returning to 0 while stopped collapses back to direct connection.
        slot.setDelay(0, { crossfade: false });
        expect(source.connect).toHaveBeenLastCalledWith(destination);
        expect(delays[1]!.disconnect).toHaveBeenCalled();
        expect(gains[1]!.disconnect).toHaveBeenCalled();
    });

    it('crossfades over 10 ms when playing (0 -> D -> D2 -> 0) and collapses back to direct after settle', () => {
        vi.useFakeTimers();
        const { context, delays, gains } = createFakeContext();
        const source = createFakeNode('source');
        const destination = createFakeNode('dest');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destination as unknown as AudioNode,
        });

        // 0 -> 0.006 while playing.
        slot.setDelay(0.006, { crossfade: true });
        expect(delays).toHaveLength(1);
        expect(gains).toHaveLength(2);
        const [fadeOutDirectGain, fadeInDelayGain] = gains;
        const expectedEnd = 2 + ROUTE_DELAY_CROSSFADE_SECONDS;
        expect(fadeOutDirectGain!.gain!.linearRampToValueAtTime).toHaveBeenCalledWith(0, expectedEnd);
        expect(fadeInDelayGain!.gain!.setValueAtTime).toHaveBeenCalledWith(0, 2);
        expect(fadeInDelayGain!.gain!.linearRampToValueAtTime).toHaveBeenCalledWith(1, expectedEnd);
        expect(delays[0]!.delayTime!.value).toBe(0.006);

        const teardownMs = (ROUTE_DELAY_CROSSFADE_SECONDS + ROUTE_DELAY_CROSSFADE_TEARDOWN_MARGIN_SECONDS) * 1000;
        vi.advanceTimersByTime(teardownMs);
        expect(fadeOutDirectGain!.disconnect).toHaveBeenCalled();

        // 0.006 -> 0.012 while playing.
        context.currentTime = 3;
        slot.setDelay(0.012, { crossfade: true });
        expect(delays).toHaveLength(2);
        expect(fadeInDelayGain!.gain!.linearRampToValueAtTime).toHaveBeenCalledWith(
            0,
            3 + ROUTE_DELAY_CROSSFADE_SECONDS
        );
        expect(gains[2]!.gain!.linearRampToValueAtTime).toHaveBeenCalledWith(1, 3 + ROUTE_DELAY_CROSSFADE_SECONDS);

        vi.advanceTimersByTime(teardownMs);
        expect(delays[0]!.disconnect).toHaveBeenCalled();

        // 0.012 -> 0 while playing settles back to direct source -> destination.
        context.currentTime = 4;
        slot.setDelay(0, { crossfade: true });
        const settleGain = gains[3]!;
        expect(settleGain.gain!.linearRampToValueAtTime).toHaveBeenCalledWith(1, 4 + ROUTE_DELAY_CROSSFADE_SECONDS);
        source.connect.mockClear();

        vi.advanceTimersByTime(teardownMs);
        expect(source.connect).toHaveBeenCalledWith(destination);
        expect(settleGain.disconnect).toHaveBeenCalled();
    });

    it('restores previous destination and throws RouteDelayDestinationError when connect fails', () => {
        const { context } = createFakeContext();
        const source = createFakeNode('source');
        const oldDest = createFakeNode('old-dest');
        const badDest = createFakeNode('bad-dest');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: oldDest as unknown as AudioNode,
        });
        source.connect.mockImplementation((target: unknown) => {
            if (target === badDest) {
                throw new Error('bad destination');
            }
        });

        let caught: unknown;
        try {
            slot.setDestination(badDest as unknown as AudioNode);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(RouteDelayDestinationError);
        expect((caught as RouteDelayDestinationError).phase).toBe('restored');
        expect(source.connect).toHaveBeenCalledWith(oldDest);
        expect(slot.getDestination()).toBe(oldDest);
    });

    it('keeps outgoing send-tap source attached through crossfade until detached', () => {
        const { context, delays } = createFakeContext();
        const oldTapGain = createFakeNode('old-tap');
        const newTapGain = createFakeNode('new-tap');
        const busInput = createFakeNode('bus');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: oldTapGain as unknown as AudioNode,
            destination: busInput as unknown as AudioNode,
        });
        slot.setDelay(0.006, { crossfade: false });
        const delay = delays[0]!;
        oldTapGain.disconnect.mockClear();

        slot.attachSource(newTapGain as unknown as AudioNode);
        expect(newTapGain.connect).toHaveBeenCalledWith(delay);
        expect(oldTapGain.disconnect).not.toHaveBeenCalled();

        slot.detachSource(oldTapGain as unknown as AudioNode);
        expect(oldTapGain.disconnect).toHaveBeenCalledWith(delay);
    });

    it('clears pending crossfade timers and disconnects nodes on dispose', () => {
        vi.useFakeTimers();
        const { context, delays, gains } = createFakeContext();
        const source = createFakeNode('source');
        const destination = createFakeNode('dest');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destination as unknown as AudioNode,
        });
        slot.setDelay(0.006, { crossfade: true });
        slot.dispose();

        expect(delays[0]!.disconnect).toHaveBeenCalled();
        expect(gains[0]!.disconnect).toHaveBeenCalled();
        expect(gains[1]!.disconnect).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rebuilds cleanly when delay changes while detached (never reconnecting a stale DelayNode)', () => {
        const { context, delays } = createFakeContext();
        const source = createFakeNode('source');
        const destA = createFakeNode('dest-a');
        const destB = createFakeNode('dest-b');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destA as unknown as AudioNode,
        });
        slot.setDelay(0.006, { crossfade: false });
        const staleDelay = delays[0]!;
        slot.setDestination(null);
        expect(staleDelay.disconnect).toHaveBeenCalled();

        slot.setDelay(0.012, { crossfade: false });
        slot.setDestination(destB as unknown as AudioNode);
        expect(delays).toHaveLength(2);
        expect(delays[1]!.delayTime!.value).toBe(0.012);
        expect(source.connect).toHaveBeenLastCalledWith(delays[1]);

        slot.setDestination(null);
        slot.setDelay(0, { crossfade: false });
        source.connect.mockClear();
        slot.setDestination(destA as unknown as AudioNode);
        expect(delays).toHaveLength(2);
        expect(source.connect).toHaveBeenCalledExactlyOnceWith(destA);
    });

    it('rolls back materializePendingDelay on source or delay connect failure with RouteDelayDestinationError', () => {
        for (const failStep of ['source', 'delay'] as const) {
            const { context, delays, gains } = createFakeContext();
            const source = createFakeNode('source');
            const destination = createFakeNode('dest');
            const slot = new RouteDelaySlot({
                context: context as unknown as AudioContext,
                source: source as unknown as AudioNode,
            });
            slot.setDelay(0.006, { crossfade: false });

            if (failStep === 'source') {
                source.connect.mockImplementation(() => {
                    throw new Error('source connect failed');
                });
            } else {
                context.createDelay.mockImplementationOnce(() => {
                    const delay = createFakeNode('delay');
                    delay.connect.mockImplementation(() => {
                        throw new Error('delay connect failed');
                    });
                    delays.push(delay);
                    return delay;
                });
            }

            let caught: unknown;
            try {
                slot.setDestination(destination as unknown as AudioNode);
            } catch (error) {
                caught = error;
            }
            expect(caught).toBeInstanceOf(RouteDelayDestinationError);
            expect((caught as RouteDelayDestinationError).phase).toBe('before-change');
            expect(delays[0]!.disconnect).toHaveBeenCalled();
            expect(gains[0]!.disconnect).toHaveBeenCalled();
            expect(slot.getDestination()).toBeNull();
        }
    });

    it('cleans up all fading branches and leaves zero timers across rapid crossfades and mid-crossfade destination switches', () => {
        vi.useFakeTimers();
        const { context, delays } = createFakeContext();
        const source = createFakeNode('source');
        const destA = createFakeNode('dest-a');
        const destB = createFakeNode('dest-b');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destA as unknown as AudioNode,
        });
        slot.setDelay(0.005, { crossfade: true });
        slot.setDelay(0.01, { crossfade: true });
        slot.setDelay(0.015, { crossfade: true });
        expect(delays).toHaveLength(3);

        // Switching destination mid-crossfade settles cleanly and cancels pending timers.
        slot.setDestination(destB as unknown as AudioNode);
        expect(vi.getTimerCount()).toBe(0);
        expect(delays[0]!.disconnect).toHaveBeenCalled();
        expect(delays[1]!.disconnect).toHaveBeenCalled();
        expect(slot.getDestination()).toBe(destB);

        // Rapid fade to zero followed by teardown leaves zero timers.
        slot.setDelay(0, { crossfade: true });
        const teardownMs = (ROUTE_DELAY_CROSSFADE_SECONDS + ROUTE_DELAY_CROSSFADE_TEARDOWN_MARGIN_SECONDS) * 1000;
        vi.advanceTimersByTime(teardownMs);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('tolerates generic disconnect errors during timer teardown and routeOutput destination changes', () => {
        vi.useFakeTimers();
        const { context, delays } = createFakeContext();
        const source = createFakeNode('source');
        const destA = createFakeNode('dest-a');
        const destB = createFakeNode('dest-b');

        const slot = new RouteDelaySlot({
            context: context as unknown as AudioContext,
            source: source as unknown as AudioNode,
            destination: destA as unknown as AudioNode,
        });
        source.disconnect.mockImplementation(() => {
            throw new Error('already detached by host');
        });

        slot.setDelay(0.006, { crossfade: true });
        delays[0]!.disconnect.mockImplementation(() => {
            throw new Error('already detached');
        });
        const teardownMs = (ROUTE_DELAY_CROSSFADE_SECONDS + ROUTE_DELAY_CROSSFADE_TEARDOWN_MARGIN_SECONDS) * 1000;
        expect(() => vi.advanceTimersByTime(teardownMs)).not.toThrow();

        // Tolerant destination swap succeeds even when previous disconnect throws a generic Error.
        expect(() =>
            slot.setDestination(destB as unknown as AudioNode, { tolerateDisconnectError: true })
        ).not.toThrow();
        expect(slot.getDestination()).toBe(destB);
        expect(vi.getTimerCount()).toBe(0);
    });
});
