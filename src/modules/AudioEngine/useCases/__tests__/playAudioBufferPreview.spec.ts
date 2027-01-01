import { beforeEach, describe, expect, it, vi } from 'vitest';

import { playAudioBufferPreview } from '../playAudioBufferPreview';

const fixture = vi.hoisted(() => ({
    context: { currentTime: 0, sampleRate: 48_000 },
}));

vi.mock('../engineAccess/getAudioContext', () => ({ getAudioContext: () => fixture.context }));
vi.mock('../engineAccess/readAudioEngine', () => ({ readAudioEngine: vi.fn() }));
vi.mock('../scheduling/createBufferSource', () => ({
    createBufferSource: () => ({
        buffer: null,
        onended: null,
        playbackRate: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
    }),
}));

const BUFFER_SECONDS = 4;

function createIntent() {
    return {
        signal: new AbortController().signal,
        isCurrent: () => true,
        release: vi.fn(),
        ready: undefined,
    };
}

function createBuffer(): AudioBuffer {
    return { duration: BUFFER_SECONDS, sampleRate: 48_000, numberOfChannels: 1 } as unknown as AudioBuffer;
}

function playRaw() {
    return playAudioBufferPreview({
        buffer: createBuffer(),
        intent: createIntent(),
        destination: {} as AudioNode,
        onEnded: vi.fn(),
    });
}

type Span = { startTime: number; endTime: number; sourceOffset: number; playbackRate: number };

function playScheduled(segments: readonly [Span, ...Span[]]) {
    return playAudioBufferPreview({
        buffer: createBuffer(),
        intent: createIntent(),
        destination: {} as AudioNode,
        onEnded: vi.fn(),
        schedule: () => ({ segments, dispose: vi.fn() }),
    });
}

describe('playAudioBufferPreview playheadSeconds', () => {
    beforeEach(() => {
        fixture.context.currentTime = 10;
    });

    it('reads an unscheduled preview at the buffer rate from its start', () => {
        const playback = playRaw();

        fixture.context.currentTime = 10.5;
        expect(playback?.playheadSeconds()).toBeCloseTo(0.5);

        fixture.context.currentTime = 11.25;
        expect(playback?.playheadSeconds()).toBeCloseTo(1.25);
    });

    it('scales the position by a tempo-synced span rate, and reads nothing before the span starts', () => {
        const playback = playScheduled([{ startTime: 12, endTime: 14, sourceOffset: 0, playbackRate: 2 }]);

        fixture.context.currentTime = 11;
        expect(playback?.playheadSeconds()).toBeNull();

        fixture.context.currentTime = 12.5;
        expect(playback?.playheadSeconds()).toBeCloseTo(1);
    });

    it('restarts at the loop offset on each loop pass', () => {
        const playback = playScheduled([
            { startTime: 12, endTime: 13, sourceOffset: 0.5, playbackRate: 1 },
            { startTime: 13, endTime: 14, sourceOffset: 0.5, playbackRate: 1 },
        ]);

        fixture.context.currentTime = 12.75;
        expect(playback?.playheadSeconds()).toBeCloseTo(1.25);

        fixture.context.currentTime = 13.25;
        expect(playback?.playheadSeconds()).toBeCloseTo(0.75);
    });

    it('reports nothing after its last span or once it is stopped', () => {
        const playback = playScheduled([{ startTime: 12, endTime: 14, sourceOffset: 0, playbackRate: 1 }]);

        fixture.context.currentTime = 14.5;
        expect(playback?.playheadSeconds()).toBeNull();

        fixture.context.currentTime = 10;
        const stopped = playRaw();
        stopped?.stop();
        fixture.context.currentTime = 10.5;
        expect(stopped?.playheadSeconds()).toBeNull();
    });
});
