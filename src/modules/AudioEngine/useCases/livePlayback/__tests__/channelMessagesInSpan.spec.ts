import { describe, expect, it } from 'vitest';

import { type AudioGraphMidiChannelEvent } from '../../../models/AudioGraphBackend';
import { channelMessagesInSpan } from '../channelMessagesInSpan';

const SAMPLE_RATE = 48_000;
const SPAN = { startSeconds: 4, endSeconds: 8 };

function step(time: number): AudioGraphMidiChannelEvent {
    return { time, channel: 0, message: { kind: 'control-change', controller: 96, value: 0 } };
}

describe('channelMessagesInSpan', () => {
    it('admits a message a sub-frame before the span start, because the writer indexes it to the start frame', () => {
        const stream = [step(SPAN.startSeconds - 0.4 / SAMPLE_RATE)];

        expect(channelMessagesInSpan(stream, SPAN, SAMPLE_RATE)).toEqual(stream);
    });

    it('leaves out a message a whole frame before the span start', () => {
        expect(channelMessagesInSpan([step(SPAN.startSeconds - 2 / SAMPLE_RATE)], SPAN, SAMPLE_RATE)).toEqual([]);
    });

    it('leaves out a message exactly one frame before the span start', () => {
        expect(channelMessagesInSpan([step(SPAN.startSeconds - 1 / SAMPLE_RATE)], SPAN, SAMPLE_RATE)).toEqual([]);
    });

    it('leaves out a message a sub-frame before the span end, which the writer indexes to the end frame', () => {
        expect(channelMessagesInSpan([step(SPAN.endSeconds - 0.4 / SAMPLE_RATE)], SPAN, SAMPLE_RATE)).toEqual([]);
    });

    it('admits the last frame inside the span', () => {
        const stream = [step(SPAN.endSeconds - 1 / SAMPLE_RATE)];

        expect(channelMessagesInSpan(stream, SPAN, SAMPLE_RATE)).toEqual(stream);
    });
});
