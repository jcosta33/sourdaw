import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSendRouting } from '../createSendRouting';

import type { BusStrip, TrackChannelStrip } from '../../../models/AudioEngineState';

type FakeParam = {
    value: number;
    setTargetAtTime: ReturnType<typeof vi.fn>;
    setValueAtTime: ReturnType<typeof vi.fn>;
    linearRampToValueAtTime: ReturnType<typeof vi.fn>;
    cancelScheduledValues: ReturnType<typeof vi.fn>;
};

type FakeNode = {
    gain?: FakeParam;
    delayTime?: FakeParam;
    maxDelayTime?: number;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function createFakeParam(initial: number): FakeParam {
    const param: FakeParam = {
        value: initial,
        setTargetAtTime: vi.fn(),
        setValueAtTime: vi.fn((next: number) => {
            param.value = next;
        }),
        linearRampToValueAtTime: vi.fn(),
        cancelScheduledValues: vi.fn(),
    };
    return param;
}

function createFakeNode(kind: 'gain' | 'delay', maxDelayTime?: number): FakeNode {
    const node: FakeNode = { connect: vi.fn(), disconnect: vi.fn() };
    if (kind === 'gain') {
        node.gain = createFakeParam(1);
    } else {
        node.maxDelayTime = maxDelayTime ?? 1;
        node.delayTime = createFakeParam(0);
    }
    return node;
}

afterEach(() => {
    vi.useRealTimers();
});

describe('createSendRouting route delay', () => {
    it('preserves send route delay across a live pre/post tap crossfade and cleans up on removeSend', () => {
        vi.useFakeTimers();
        const delays: FakeNode[] = [];
        const gains: FakeNode[] = [];
        const context = {
            currentTime: 1,
            createGain: vi.fn(() => {
                const gain = createFakeNode('gain');
                gains.push(gain);
                return gain;
            }),
            createDelay: vi.fn((maxDelayTime = 1) => {
                const delay = createFakeNode('delay', maxDelayTime);
                delays.push(delay);
                return delay;
            }),
        };
        const preFaderSendGate = createFakeNode('gain');
        const postFaderSendGate = createFakeNode('gain');
        const strip = { preFaderSendGate, postFaderSendGate } as unknown as TrackChannelStrip;
        const busInput = createFakeNode('gain');
        const bus = { gainNode: busInput } as unknown as BusStrip;

        const routing = createSendRouting({
            readContext: () => context as unknown as AudioContext,
            isFallback: () => false,
            readTrackStrip: (id) => (id === 't1' ? strip : undefined),
            ensureBusStrip: () => ({ value: bus, changed: false }),
            scheduleTrackSendAutomation: vi.fn(),
            mutateRuntimeGraph: (mutation) => {
                mutation();
            },
        });

        routing.setSend('t1', 'b1', 0.8, false);
        expect(delays).toHaveLength(0);

        routing.setSendRouteDelay('t1', 'b1', 0.006, { crossfade: false });
        expect(delays).toHaveLength(1);
        expect(delays[0]!.delayTime!.value).toBe(0.006);
        expect(routing.getSendRouteDelay('t1', 'b1')).toBe(0.006);

        // Switch post-fader -> pre-fader while route delay is active.
        routing.setSend('t1', 'b1', 0.8, true);
        const oldTapGain = gains[0]!;
        const newTapGain = gains[2]!;
        expect(newTapGain.connect).toHaveBeenCalledWith(delays[0]);
        expect(oldTapGain.disconnect).not.toHaveBeenCalledWith(delays[0]);

        vi.advanceTimersByTime(50);
        expect(oldTapGain.disconnect).toHaveBeenCalledWith(delays[0]);

        routing.removeSend('t1', 'b1');
        expect(delays[0]!.disconnect).toHaveBeenCalled();
        expect(routing.getSendRouteDelay('t1', 'b1')).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    });
});
