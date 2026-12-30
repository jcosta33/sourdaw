import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { advance } from '../../../__tests__/pictureSurroundings';
import { TAP_POLL_MS, useDeviceOutputTap } from '../useDeviceOutputTap';

const engine = vi.hoisted(() => ({ available: true, node: null as unknown }));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    isEngineAudioAvailable: () => engine.available,
    getDeviceOutputNode: () => engine.node,
}));

/** A device's output node, which remembers what it is connected to and refuses to remove what it is not. */
function createNode() {
    const connected = new Set<unknown>();
    const other = { name: 'the track chain' };
    connected.add(other);
    const node = {
        connected,
        other,
        context: {
            createAnalyser: vi.fn(() => ({ fftSize: 2048 })),
        },
        connect: vi.fn((destination: unknown) => {
            connected.add(destination);
        }),
        disconnect: vi.fn((destination?: unknown) => {
            if (destination === undefined) {
                connected.clear();
            } else if (!connected.delete(destination)) {
                throw new Error('InvalidAccessError');
            }
        }),
    };
    return node;
}

function renderTap(active = true) {
    const view = renderHook(({ on }) => useDeviceOutputTap('fermenter-1', on), { initialProps: { on: active } });
    advance(0);
    return view;
}

beforeEach(() => {
    vi.useFakeTimers();
    engine.available = true;
    engine.node = null;
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
});

describe('useDeviceOutputTap', () => {
    it('connects one analyser of 8192 samples to the device node', () => {
        const node = createNode();
        engine.node = node;

        const { result } = renderTap();

        expect(node.context.createAnalyser).toHaveBeenCalledTimes(1);
        expect(result.current.analyser?.fftSize).toBe(8192);
        expect(node.connected).toContain(result.current.analyser);
    });

    it('picks up a node that was not there yet', () => {
        const { result } = renderTap();
        expect(result.current.analyser).toBeNull();

        const node = createNode();
        engine.node = node;
        advance(TAP_POLL_MS);

        expect(node.connected).toContain(result.current.analyser);
    });

    it('moves to a replaced node and takes only its own connection from the old one', () => {
        const first = createNode();
        engine.node = first;
        const { result } = renderTap();
        const before = result.current.analyser;

        const second = createNode();
        engine.node = second;
        advance(TAP_POLL_MS);

        expect([...first.connected]).toEqual([first.other]);
        expect(result.current.analyser).not.toBe(before);
        expect(second.connected).toContain(result.current.analyser);
    });

    it('lays its connection again after the engine cut every connection of the node', () => {
        const node = createNode();
        engine.node = node;
        const { result } = renderTap();

        node.disconnect();
        advance(TAP_POLL_MS);

        expect(node.connected).toContain(result.current.analyser);
        expect(node.context.createAnalyser).toHaveBeenCalledTimes(1);
    });

    it('removes only its own connection when the tab is hidden, even where it was already cut', () => {
        const node = createNode();
        engine.node = node;
        const { result, rerender } = renderTap();
        node.disconnect();
        node.connect(node.other);
        node.disconnect.mockClear();

        rerender({ on: false });

        expect([...node.connected]).toEqual([node.other]);
        expect(node.disconnect.mock.calls).toEqual([[expect.anything()]]);
        expect(result.current.analyser).toBeNull();
    });

    it('makes no analyser while hidden', () => {
        const node = createNode();
        engine.node = node;

        renderTap(false);
        advance(TAP_POLL_MS * 2);

        expect(node.context.createAnalyser).not.toHaveBeenCalled();
    });

    it('reports an engine that could not start and makes no analyser', () => {
        engine.available = false;
        const node = createNode();
        engine.node = node;

        const { result } = renderTap();

        expect(result.current).toEqual({ analyser: null, engineAvailable: false });
        expect(node.context.createAnalyser).not.toHaveBeenCalled();
    });
});
