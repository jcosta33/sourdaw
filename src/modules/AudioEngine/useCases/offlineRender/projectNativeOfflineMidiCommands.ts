import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphScheduledMidiEvent, type AudioGraphScheduleMidiCommand } from '../../models/AudioGraphBackend';
import { projectLiveMidiProgramme, type LiveMidiProgrammeInput } from '../livePlayback/projectLiveMidiProgramme';

import { listHeldPedalLifts, type PedalMove } from './heldPedalLifts';
import { type NativeOfflineHostedRuntime } from './nativeOfflineHostedDevice';

/** What the notes are projected from: the render's captured musical projections, not live stores. */
export type NativeOfflineMidiSource = Omit<
    LiveMidiProgrammeInput,
    'stripTracks' | 'attachedInstanceIds' | 'bakedStripIds' | 'carriedStripIds' | 'span' | 'honorMuted'
>;

type TargetNotesInput = Readonly<{
    target: ReturnType<typeof projectLiveMidiProgramme>['targets'][number]['target'];
    events: readonly AudioGraphScheduledMidiEvent[];
    beyondEvents: readonly AudioGraphScheduledMidiEvent[];
    regionEndSeconds: number | undefined;
    compensationDelaySeconds: number;
    probabilitySeed: number;
}>;

/** A controller move an event carries, or none for a note, a bend or any other message. */
function readControllerMove(event: AudioGraphScheduledMidiEvent): PedalMove[] {
    if (!('message' in event) || event.message.kind !== 'control-change') {
        return [];
    }
    return [{ time: event.time, channel: event.channel, ...event.message }];
}

function projectTargetCommand({
    target,
    events,
    beyondEvents,
    regionEndSeconds,
    compensationDelaySeconds,
    probabilitySeed,
}: TargetNotesInput): AudioGraphScheduleMidiCommand {
    let notes: AudioGraphScheduledMidiEvent[] = [...events];
    if (regionEndSeconds !== undefined) {
        const bounded = events.map((event) => ({ ...event, time: Math.min(event.time, regionEndSeconds) }));
        const lifts = listHeldPedalLifts(
            bounded.flatMap(readControllerMove),
            regionEndSeconds,
            beyondEvents.flatMap(readControllerMove)
        ).map(({ controller, channel }): AudioGraphScheduledMidiEvent => ({
            time: regionEndSeconds,
            channel,
            message: { kind: 'control-change', controller, value: 0 },
        }));
        notes = [...bounded, ...lifts];
    }
    return {
        kind: 'schedule-midi',
        target,
        probabilitySeed,
        notes: notes.map((event) => ({ ...event, time: event.time + compensationDelaySeconds })),
    };
}

/**
 * The `schedule-midi` a hosted-instrument track owes the native export (#6777).
 *
 * One producer with live (`projectLiveMidiProgramme`), so comping, loop
 * expansion, groove, chord transposition, overlap trim and the chance roll are
 * the numbers the browser and the Web Audio export already use; this adds only
 * the export's own span and the strip's latency compensation, which the Web
 * Audio note path and the native audio clips both add. `regionEndSeconds`
 * bounds Mixdown's programme and releases held notes/pedals there; when omitted
 * (freeze/bounce subgraph), notes play through the tail (`durationSeconds`).
 */
export function projectNativeOfflineMidiCommands(input: {
    track: Track;
    stripTracks?: readonly Track[];
    hostedRuntime: NativeOfflineHostedRuntime;
    source: NativeOfflineMidiSource;
    /** Whether a muted routed source withholds its notes; isolated freeze/bounce passes false. */
    honorMuted?: boolean;
    /** Musical region end before tail; omitted for freeze/bounce subgraph renders. */
    regionEndSeconds?: number;
    /** Render duration (tail included), bounding the unbounded programme span. */
    durationSeconds?: number;
    compensationDelaySeconds: number;
}): readonly AudioGraphScheduleMidiCommand[] {
    const { track, stripTracks, hostedRuntime, source, compensationDelaySeconds } = input;
    const resolvedStripTracks: Track[] = [];
    if (stripTracks) {
        resolvedStripTracks.push(...stripTracks);
    }
    if (!resolvedStripTracks.some((candidate) => candidate.id === track.id)) {
        resolvedStripTracks.unshift(track);
    }
    const programmeEndSeconds = input.regionEndSeconds ?? input.durationSeconds ?? Number.POSITIVE_INFINITY;
    const programmeInput = {
        ...source,
        stripTracks: resolvedStripTracks,
        attachedInstanceIds: hostedRuntime.loadedInstanceIds,
        bakedStripIds: new Set<string>(),
        carriedStripIds: new Set([track.id]),
        honorMuted: input.honorMuted,
    };
    const programme = projectLiveMidiProgramme({
        ...programmeInput,
        span: { startSeconds: 0, endSeconds: programmeEndSeconds },
    });
    if (input.regionEndSeconds === undefined) {
        return programme.targets.map(({ target, events }) =>
            projectTargetCommand({
                target,
                events,
                beyondEvents: [],
                regionEndSeconds: undefined,
                compensationDelaySeconds,
                probabilitySeed: source.probabilitySeed,
            })
        );
    }
    const beyondRegion = projectLiveMidiProgramme({
        ...programmeInput,
        span: { startSeconds: input.regionEndSeconds, endSeconds: Number.POSITIVE_INFINITY },
    });
    return programme.targets.map(({ target, events }) =>
        projectTargetCommand({
            target,
            events,
            beyondEvents: beyondRegion.targets
                .filter((later) => later.target.trackId === target.trackId && later.target.deviceId === target.deviceId)
                .flatMap((later) => later.events),
            regionEndSeconds: input.regionEndSeconds,
            compensationDelaySeconds,
            probabilitySeed: source.probabilitySeed,
        })
    );
}
