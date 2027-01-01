import { ensureTrackStrip } from '#/modules/AudioEngine/useCases';
import { type MidiStoreState } from '#/modules/MIDI/stores';

import { type TransportState } from '../../models/TransportState';
import { type TempoChange } from '../../stores/tempoMapStore';

import { type MidiNoteExpressionWindow } from './createMidiNoteExpressionWindow';
import { type MidiStoredControllerWindow } from './createMidiStoredControllerWindow';
import { type MidiWindowClock } from './createMidiWindowClock';
import { type createSynthAutomationWindow } from './createSynthAutomationWindow';
import { emitMidiWindowEvent } from './emitMidiWindowEvent';
import { liveMidiProcessor, type LiveMidiProcessorEvent } from './liveMidiProcessor';
import { type LiveYeastNote } from './liveYeastNoteContract';
import {
    type MidiWindowClip,
    type MidiWindowTrackPlanner,
    type PlannedMidiCandidate,
    type PlannedMidiIteration,
} from './midiWindowTrackPlanTypes';
import { createMidiWindowTrackPlanner } from './planMidiWindowTrackEvents';
import { type PreparedInitialMidiWindow } from './prepareInitialMidiWindow';
import { prepareYeastTrackNotes, type PreparedYeastTrackNotes } from './prepareYeastTrackNotes';
import {
    createMidiTrackPlayback,
    type MidiNoteRoute,
    type MidiTrackPlayback,
    type MidiTrackPlaybackInput,
    type SchedulerTrack,
    type StoredControllerTarget,
} from './resolveMidiTrackPlayback';
import { resolveMidiWindowClips } from './resolveMidiWindowClips';
import { resolveScheduledMidiInstrument } from './resolveScheduledMidiInstrument';
import { createSameFramePostQueue, type SameFramePostQueue } from './sameFramePostQueue';
import { scheduleFrozenTrack } from './scheduleFrozenTrack';
import { type SchedulerCancellation } from './schedulerCancellation';
import { type trackMidiFxWindow } from './trackMidiFxPassCache';

export type MidiTrackWindowContext = {
    midiState: MidiStoreState;
    tracks: readonly SchedulerTrack[];
    changes: readonly TempoChange[];
    transport: TransportState;
    automationLanes: MidiTrackPlaybackInput['automationLanes'];
    fromBeat: number;
    toBeat: number;
    accumulatedPosition: number;
    currentTempo: number;
    clockFloorBeat: number;
    rawSegmentFloorBeat: number;
    eventSchedulingAnchor: number | undefined;
    opensAtRelocation: boolean;
    floorsToWindowStart: boolean;
    scheduledFrozenTracks: Set<string>;
    activeAudioSources: AudioBufferSourceNode[];
    initialSchedulingAnchor: number | undefined;
    preparedInitialWindow: PreparedInitialMidiWindow | undefined;
    cancellation: SchedulerCancellation | undefined;
    isCurrent: () => boolean;
    midiFxWindow: ReturnType<typeof trackMidiFxWindow>;
    voice: MidiTrackPlaybackInput['voice'];
    onTrackComplete: ((trackId: string) => void) | undefined;
    clock: MidiWindowClock;
    storedControllers: MidiStoredControllerWindow;
    expressions: MidiNoteExpressionWindow;
    synthAutomation: ReturnType<typeof createSynthAutomationWindow>;
};

function completeTrack(context: MidiTrackWindowContext, track: SchedulerTrack): void {
    if (context.isCurrent()) {
        context.onTrackComplete?.(track.id);
    }
}

function markVoicedPreparedYeastNote(
    voicedPreparedYeastNoteIds: Set<string>,
    yeastNotes: PreparedYeastTrackNotes | null | undefined,
    noteId: string,
    voicesNote: boolean
): void {
    if (voicesNote && yeastNotes?.processedEventsByNoteId.has(noteId)) {
        voicedPreparedYeastNoteIds.add(noteId);
    }
}

/** Accepts the prepared outputs of the notes this window voiced, when the window is still current. */
function acceptVoicedPreparedYeastNoteEvents(
    yeastNotes: PreparedYeastTrackNotes | null | undefined,
    voicedPreparedYeastNoteIds: ReadonlySet<string>,
    trackId: string,
    isCurrent: () => boolean
): void {
    if (isCurrent() && yeastNotes?.preparedStartup) {
        const voicedEvents = new Set<LiveMidiProcessorEvent>();
        for (const noteId of voicedPreparedYeastNoteIds) {
            for (const event of yeastNotes.processedEventsByNoteId.get(noteId) ?? []) {
                voicedEvents.add(event);
            }
        }
        const acceptedEvents = yeastNotes.processedEvents.filter((event) => voicedEvents.has(event));
        liveMidiProcessor
            .read('scheduleMidiNotes')
            .acceptPreparedOutputNotes(acceptedEvents, trackId, yeastNotes.preparedStartup);
    }
}

async function prepareTrackYeast(
    context: MidiTrackWindowContext,
    track: SchedulerTrack,
    clips: MidiWindowClip[],
    yeastDevice: SchedulerTrack['devices'][number] | undefined
): Promise<PreparedYeastTrackNotes | null | undefined> {
    if (context.preparedInitialWindow) {
        return context.preparedInitialWindow.yeastByTrack.get(track.id);
    }
    if (!yeastDevice) {
        return undefined;
    }
    return prepareYeastTrackNotes(
        track,
        clips,
        context.midiState,
        context.fromBeat,
        context.toBeat,
        context.changes,
        context.transport,
        context.cancellation,
        undefined,
        yeastDevice
    );
}

type TrackWindowPlannerInput = {
    context: MidiTrackWindowContext;
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    route: MidiNoteRoute;
    hasYeastTransform: boolean;
    liveYeastNotesByRoute: ReadonlyMap<string, LiveYeastNote[]>;
    trackScopedYeastNoteIds: ReadonlySet<string>;
};

function createTrackWindowPlanner({
    context,
    track,
    instrumentTrack,
    route,
    hasYeastTransform,
    liveYeastNotesByRoute,
    trackScopedYeastNoteIds,
}: TrackWindowPlannerInput): MidiWindowTrackPlanner {
    // The whole timeline, read when the first note that can bend starts: the
    // bend in force at its start is the last move of any earlier clip.
    const readChannelBend = context.expressions.createChannelBendReader(track, instrumentTrack.id);
    return createMidiWindowTrackPlanner({
        track,
        instrumentTrack,
        midiState: context.midiState,
        changes: context.changes,
        transport: context.transport,
        fromBeat: context.fromBeat,
        toBeat: context.toBeat,
        eventSchedulingAnchor: context.eventSchedulingAnchor,
        rawSegmentFloorBeat: context.rawSegmentFloorBeat,
        clockFloorBeat: context.clockFloorBeat,
        clock: context.clock,
        midiFxWindow: context.midiFxWindow,
        route,
        hasYeastTransform,
        liveYeastNotesByRoute,
        trackScopedYeastNoteIds,
        readChannelBend,
        resolveScheduledMpeParams: context.expressions.resolveScheduledMpeParams,
    });
}

function scheduleFrozenTrackIfNeeded(
    context: MidiTrackWindowContext,
    track: SchedulerTrack,
    frozenBufferId: string
): void {
    // Dedup per session (same contract as scheduleAudioClips): the whole frozen
    // buffer is scheduled in a single shot anchored to the absolute start time,
    // so without the guard every 10 ms tick would layer another copy of the
    // track on top of the previous ones. The key includes the frozenBufferId so
    // an unfreeze → refreeze (same track.id, new buffer) invalidates the dedup
    // entry and the refrozen render is scheduled instead of staying silent for
    // the rest of the session.
    const frozenKey = `${track.id}:${frozenBufferId}`;
    if (context.scheduledFrozenTracks.has(frozenKey)) {
        return;
    }
    let floorBeat: number | null = null;
    if (context.floorsToWindowStart) {
        floorBeat = context.fromBeat;
    }
    const scheduled = scheduleFrozenTrack(
        track,
        context.accumulatedPosition,
        context.activeAudioSources,
        context.currentTempo,
        floorBeat,
        context.initialSchedulingAnchor
    );
    if (scheduled) {
        context.scheduledFrozenTracks.add(frozenKey);
    }
}

function settleGapTrack({
    context,
    track,
    instrumentTrack,
    playback,
    resumesAfterMute,
}: {
    context: MidiTrackWindowContext;
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    playback: MidiTrackPlayback;
    resumesAfterMute: boolean;
}): void {
    let target: StoredControllerTarget | null = null;
    if ((context.opensAtRelocation || resumesAfterMute) && !playback.hasYeastTransform) {
        const strip = ensureTrackStrip(instrumentTrack.id);
        target = playback.resolveStoredControllerTarget(strip);
    }
    context.storedControllers.settleGapWindow({ track, instrumentTrack, target, resumesAfterMute });
}

function runCandidateProjections({
    context,
    track,
    instrumentTrack,
    candidate,
    posts,
    strip,
    yeastNotes,
    voicedPreparedYeastNoteIds,
}: {
    context: MidiTrackWindowContext;
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    candidate: PlannedMidiCandidate;
    posts: SameFramePostQueue;
    strip: ReturnType<typeof ensureTrackStrip>;
    yeastNotes: PreparedYeastTrackNotes | null | undefined;
    voicedPreparedYeastNoteIds: Set<string>;
}): boolean {
    for (const projectedNote of candidate.projectedNotes) {
        const admission = candidate.admitProjected(projectedNote);
        if (!admission) {
            continue;
        }
        if (!context.isCurrent()) {
            return false;
        }
        const planned = candidate.planAdmitted(admission);
        if (!planned) {
            continue;
        }
        const voicesNote = emitMidiWindowEvent({
            event: planned,
            posts,
            voice: context.voice,
            synthAutomation: context.synthAutomation,
            track,
            instrumentTrack,
            expression: context.expressions,
            strip,
        });
        markVoicedPreparedYeastNote(voicedPreparedYeastNoteIds, yeastNotes, planned.noteId, voicesNote);
    }
    return true;
}

function runTrackClips({
    context,
    track,
    instrumentTrack,
    route,
    planner,
    clips,
    posts,
    strip,
    yeastNotes,
    voicedPreparedYeastNoteIds,
}: {
    context: MidiTrackWindowContext;
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    route: MidiNoteRoute;
    planner: MidiWindowTrackPlanner;
    clips: readonly MidiWindowClip[];
    posts: SameFramePostQueue;
    strip: ReturnType<typeof ensureTrackStrip>;
    yeastNotes: PreparedYeastTrackNotes | null | undefined;
    voicedPreparedYeastNoteIds: Set<string>;
}): boolean {
    for (const clip of clips) {
        const clipPlan = planner.planClip(clip);
        // Every clip of this track posts through one queue, so the order a
        // frame's events reach the instrument does not depend on the clip order.
        context.storedControllers.scheduleClipControllers({
            trackId: instrumentTrack.id,
            target: route.storedControllerTarget,
            clip,
            queue: posts,
        });
        for (let iteration = clipPlan.startIndex; iteration < clipPlan.endIndex; iteration++) {
            if (!context.isCurrent()) {
                return false;
            }
            const iterationPlan = clipPlan.planIteration(iteration);
            const reached = runIterationNotes({
                context,
                track,
                instrumentTrack,
                iterationPlan,
                posts,
                strip,
                yeastNotes,
                voicedPreparedYeastNoteIds,
            });
            if (!reached) {
                return false;
            }
        }
    }
    return true;
}

function runIterationNotes({
    context,
    track,
    instrumentTrack,
    iterationPlan,
    posts,
    strip,
    yeastNotes,
    voicedPreparedYeastNoteIds,
}: {
    context: MidiTrackWindowContext;
    track: SchedulerTrack;
    instrumentTrack: SchedulerTrack;
    iterationPlan: PlannedMidiIteration;
    posts: SameFramePostQueue;
    strip: ReturnType<typeof ensureTrackStrip>;
    yeastNotes: PreparedYeastTrackNotes | null | undefined;
    voicedPreparedYeastNoteIds: Set<string>;
}): boolean {
    for (const note of iterationPlan.notes) {
        if (!context.isCurrent()) {
            return false;
        }
        const candidate = iterationPlan.planCandidate(note);
        if (!candidate) {
            continue;
        }
        const reached = runCandidateProjections({
            context,
            track,
            instrumentTrack,
            candidate,
            posts,
            strip,
            yeastNotes,
            voicedPreparedYeastNoteIds,
        });
        if (!reached) {
            return false;
        }
    }
    return true;
}

type PreparedMidiTrackWindow = {
    playback: MidiTrackPlayback;
    instrumentTrack: SchedulerTrack;
};

function prepareMidiTrackWindow(
    context: MidiTrackWindowContext,
    track: SchedulerTrack
): PreparedMidiTrackWindow | null {
    const instrumentRoute = resolveScheduledMidiInstrument(context.tracks, track);
    if (!instrumentRoute) {
        context.expressions.keepHeldNoteExpressionOnReceiver(track.id, undefined);
        completeTrack(context, track);
        return null;
    }
    const { instrumentTrack, routed, frozenBufferId } = instrumentRoute;
    const playback = createMidiTrackPlayback({
        track,
        instrumentTrack,
        tracks: context.tracks,
        voice: context.voice,
        automationLanes: context.automationLanes,
    });
    // A bypass or a swap panics the notes the instrument was voicing outside the
    // transport teardown, so what a muted or gapped window left parked for them
    // must not post to the voice that is gone, or to the next note the
    // instrument starts on that pitch.
    context.expressions.keepHeldNoteExpressionOnReceiver(track.id, playback.playbackReceiverId);

    let withheld: boolean;
    if (routed) {
        withheld = context.storedControllers.withholdRoutedTrack(track, instrumentTrack);
    } else {
        withheld = context.storedControllers.withholdTrack(track);
    }
    if (withheld) {
        completeTrack(context, track);
        return null;
    }
    if (frozenBufferId) {
        scheduleFrozenTrackIfNeeded(context, track, frozenBufferId);
        completeTrack(context, track);
        return null;
    }
    return { playback, instrumentTrack };
}

/**
 * Runs one MIDI track's share of a scheduler window after the entry has chosen
 * it. It owns the per-track order: receiver keep, withhold, frozen dedup, gap
 * settle, yeast preparation, then the clip/pass/note emission and the closing
 * expression and stored-controller work. It returns false when the window was
 * cancelled, so the entry stops before the final release sweep.
 */
export async function scheduleMidiTrackWindow(
    context: MidiTrackWindowContext,
    track: SchedulerTrack
): Promise<boolean> {
    const prepared = prepareMidiTrackWindow(context, track);
    if (!prepared) {
        return true;
    }
    const { playback, instrumentTrack } = prepared;

    const resumesAfterMute = context.storedControllers.takeResumeAfterMute(track);
    const activeMidiClips = resolveMidiWindowClips(track, context.fromBeat, context.toBeat);
    if (activeMidiClips.length === 0) {
        settleGapTrack({ context, track, instrumentTrack, playback, resumesAfterMute });
        completeTrack(context, track);
        return true;
    }

    const yeastNotes = await prepareTrackYeast(context, track, activeMidiClips, playback.yeastDevice);
    if (playback.hasYeastTransform && !yeastNotes) {
        return false;
    }
    const liveYeastNotesByRoute = yeastNotes?.liveYeastNotesByRoute ?? new Map<string, LiveYeastNote[]>();
    const trackScopedYeastNoteIds = yeastNotes?.trackScopedYeastNoteIds ?? new Set<string>();
    const voicedPreparedYeastNoteIds = new Set<string>();

    const posts = createSameFramePostQueue();
    const strip = ensureTrackStrip(instrumentTrack.id);
    const route = playback.resolveRoute(strip);
    const planner = createTrackWindowPlanner({
        context,
        track,
        instrumentTrack,
        route,
        hasYeastTransform: playback.hasYeastTransform,
        liveYeastNotesByRoute,
        trackScopedYeastNoteIds,
    });
    const reached = runTrackClips({
        context,
        track,
        instrumentTrack,
        route,
        planner,
        clips: activeMidiClips,
        posts,
        strip,
        yeastNotes,
        voicedPreparedYeastNoteIds,
    });
    if (!reached) {
        return false;
    }
    context.expressions.postHeldNoteExpression(track, instrumentTrack.id, posts, resumesAfterMute);
    context.storedControllers.restoreAfterTrack({
        track,
        instrumentTrack,
        target: route.storedControllerTarget,
        resumesAfterMute,
        queue: posts,
    });
    posts.flush(context.isCurrent);
    acceptVoicedPreparedYeastNoteEvents(yeastNotes, voicedPreparedYeastNoteIds, track.id, context.isCurrent);
    completeTrack(context, track);
    return true;
}
