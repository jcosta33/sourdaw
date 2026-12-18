import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphScheduledMidiEvent, type AudioGraphScheduleMidiCommand } from '../../models/AudioGraphBackend';
import { projectLiveMidiProgramme, type LiveMidiProgrammeInput } from '../livePlayback/projectLiveMidiProgramme';

import { listHeldPedalLifts, type PedalMove } from './heldPedalLifts';
import { type NativeOfflineHostedRuntime } from './nativeOfflineHostedDevice';

/** What the notes are projected from: the render's captured musical projections, not live stores. */
export type NativeOfflineMidiSource = Omit<
    LiveMidiProgrammeInput,
    'stripTracks' | 'attachedInstanceIds' | 'bakedStripIds' | 'carriedStripIds' | 'span'
>;

/** A controller move an event carries, or none for a note, a bend or any other message. */
function readControllerMove(event: AudioGraphScheduledMidiEvent): PedalMove[] {
    if (!('message' in event) || event.message.kind !== 'control-change') {
        return [];
    }
    return [{ time: event.time, channel: event.channel, ...event.message }];
}

/**
 * The `schedule-midi` a hosted-instrument track owes the native export (#6777).
 *
 * One producer with live (`projectLiveMidiProgramme`), so comping, loop
 * expansion, groove, chord transposition, overlap trim and the chance roll are
 * the numbers the browser and the Web Audio export already use; this adds only
 * the export's own span (the whole render, from its frame 0) and the strip's
 * latency compensation, which the Web Audio note path and the native audio
 * clips both add and which moves every event of one strip by the same figure.
 *
 * The track must already be admitted by `nativeOfflineInstrumentSink`: it
 * names the one device the notes address, so the producer's sink law and the
 * selection's cannot disagree.
 */
export function projectNativeOfflineMidiCommands(input: {
    track: Track;
    hostedRuntime: NativeOfflineHostedRuntime;
    source: NativeOfflineMidiSource;
    /**
     * Render-time seconds after which no note or controller starts, before
     * `compensationDelaySeconds`. A note held across it is released at it, so
     * the instrument's release stage rings into the tail.
     */
    regionEndSeconds: number;
    compensationDelaySeconds: number;
}): readonly AudioGraphScheduleMidiCommand[] {
    const { track, hostedRuntime, source, regionEndSeconds, compensationDelaySeconds } = input;
    const programme = projectLiveMidiProgramme({
        ...source,
        stripTracks: [track],
        attachedInstanceIds: hostedRuntime.loadedInstanceIds,
        bakedStripIds: new Set(),
        carriedStripIds: new Set([track.id]),
        span: { startSeconds: 0, endSeconds: regionEndSeconds },
    });
    return programme.targets.map(({ target, events }): AudioGraphScheduleMidiCommand => {
        // A note held across the region end is released there; a pedal still down there is lifted there.
        const bounded = events.map((event) => ({ ...event, time: Math.min(event.time, regionEndSeconds) }));
        const lifts = listHeldPedalLifts(bounded.flatMap(readControllerMove), regionEndSeconds).map(
            ({ controller, channel }): AudioGraphScheduledMidiEvent => ({
                time: regionEndSeconds,
                channel,
                message: { kind: 'control-change', controller, value: 0 },
            })
        );
        return {
            kind: 'schedule-midi',
            target,
            probabilitySeed: source.probabilitySeed,
            notes: [...bounded, ...lifts].map((event) => ({ ...event, time: event.time + compensationDelaySeconds })),
        };
    });
}
