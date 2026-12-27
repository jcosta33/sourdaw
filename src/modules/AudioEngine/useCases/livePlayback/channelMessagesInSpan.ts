import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';

import { secondsToFrames } from './secondsToFrames';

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
    const startFrame = secondsToFrames(span.startSeconds, sampleRate);
    const endFrame = secondsToFrames(span.endSeconds, sampleRate);
    return stream.filter((event) => {
        const frame = secondsToFrames(event.time, sampleRate);
        return frame >= startFrame && frame < endFrame;
    });
}
