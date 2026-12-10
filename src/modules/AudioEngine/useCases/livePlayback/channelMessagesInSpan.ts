import { type AudioGraphMidiChannelEvent } from '../../models/AudioGraphBackend';

/** The messages of a stream that fall inside the half-open span, in posting order. */
export function channelMessagesInSpan(
    stream: readonly AudioGraphMidiChannelEvent[],
    span: Readonly<{ startSeconds: number; endSeconds: number }>
): AudioGraphMidiChannelEvent[] {
    return stream.filter((event) => event.time >= span.startSeconds && event.time < span.endSeconds);
}
