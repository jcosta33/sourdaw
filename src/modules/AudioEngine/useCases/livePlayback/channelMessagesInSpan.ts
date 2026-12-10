import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';

import { frameAt } from './frameAt';

/**
 * The messages of a stream that fall inside the half-open span, in posting
 * order. Admitted by sample frame, the unit the chase's fold and the writer
 * index with, so a message and a span edge one frame names are never split by
 * a sub-frame difference in seconds.
 */
export function channelMessagesInSpan(
    stream: readonly AudioGraphMidiChannelEvent[],
    span: Readonly<{ startSeconds: number; endSeconds: number }>,
    sampleRate: number
): AudioGraphMidiChannelEvent[] {
    const startFrame = frameAt(span.startSeconds, sampleRate);
    const endFrame = frameAt(span.endSeconds, sampleRate);
    return stream.filter((event) => {
        const frame = frameAt(event.time, sampleRate);
        return frame >= startFrame && frame < endFrame;
    });
}
