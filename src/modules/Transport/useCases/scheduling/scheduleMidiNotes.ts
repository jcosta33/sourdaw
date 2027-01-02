import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { builtinSynthVoice } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';

import { BEAT_EPSILON } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { MAX_GROOVE_STAGE_DISPLACEMENT_BEATS } from '../../services/midiSchedulerWindowGeometry';
import { tempoMapStore } from '../../stores/tempoMapStore';
import { schedulerSession } from '../playheadScheduler/schedulerSession';

import { createMidiNoteExpressionWindow, type MidiTrackPlaybackReceiverFacts } from './createMidiNoteExpressionWindow';
import { createMidiStoredControllerWindow } from './createMidiStoredControllerWindow';
import { createMidiWindowClock } from './createMidiWindowClock';
import { createSynthAutomationWindow } from './createSynthAutomationWindow';
import { detachSoundingNoteExpression } from './detachSoundingNoteExpression';
import { collectPreFaderSidechainSourceIds } from './hasActivePreFaderSidechainFeed';
import { createMidiTrackPlayback, type SchedulerTrack } from './resolveMidiTrackPlayback';
import { resolveScheduledMidiInstrument } from './resolveScheduledMidiInstrument';
import { scheduleMidiTrackWindow, type MidiTrackWindowContext } from './scheduleMidiTrackWindow';
import { trackMidiFxWindow } from './trackMidiFxPassCache';

import type { PreparedInitialMidiWindow } from './prepareInitialMidiWindow';
import type { SchedulerCancellation } from './schedulerCancellation';

type CreateMidiWindowContextInput = {
    midiFxWindow: ReturnType<typeof trackMidiFxWindow>;
    fromBeat: number;
    toBeat: number;
    accumulatedPosition: number;
    transport: TransportState;
    currentTempo: number;
    scheduledFrozenTracks: Set<string>;
    activeAudioSources: AudioBufferSourceNode[];
    initialSchedulingAnchor: number | undefined;
    eventSchedulingAnchor: number | undefined;
    opensAtRelocation: boolean;
    preparedInitialWindow: PreparedInitialMidiWindow | undefined;
    cancellation: SchedulerCancellation | undefined;
    onTrackComplete: ((trackId: string) => void) | undefined;
    isCurrent: () => boolean;
    soundingAtRelocation: ReturnType<typeof detachSoundingNoteExpression> | undefined;
};

type CreateMidiWindowServicesInput = {
    tracks: MidiTrackWindowContext['tracks'];
    midiState: MidiTrackWindowContext['midiState'];
    voice: MidiTrackWindowContext['voice'];
    automationLanes: MidiTrackWindowContext['automationLanes'];
    fromBeat: number;
    toBeat: number;
    eventSchedulingAnchor: number | undefined;
    opensAtRelocation: boolean;
    soundingAtRelocation: ReturnType<typeof detachSoundingNoteExpression> | undefined;
    clock: MidiTrackWindowContext['clock'];
    isCurrent: () => boolean;
    busTrackIds: ReadonlySet<string>;
    preFaderSidechainSourceIds: ReadonlySet<string>;
};

function collectEnabledBusIds(tracks: readonly Track[]): ReadonlySet<string> {
    return new Set(
        tracks.filter((candidate) => candidate.kind === 'bus' && !candidate.disabled).map((candidate) => candidate.id)
    );
}

function createMidiWindowServices(input: CreateMidiWindowServicesInput): {
    expressions: MidiTrackWindowContext['expressions'];
    storedControllers: MidiTrackWindowContext['storedControllers'];
    synthAutomation: MidiTrackWindowContext['synthAutomation'];
} {
    function readTrackPlaybackFacts(track: SchedulerTrack): MidiTrackPlaybackReceiverFacts {
        const route = resolveScheduledMidiInstrument(input.tracks, track);
        if (!route) {
            return { playbackReceiverId: undefined, instrumentTrackId: track.id, frozenBufferId: undefined };
        }
        return createMidiTrackPlayback({
            track,
            instrumentTrack: route.instrumentTrack,
            tracks: input.tracks,
            voice: input.voice,
            automationLanes: input.automationLanes,
        });
    }
    const expressions = createMidiNoteExpressionWindow({
        midiState: input.midiState,
        tracks: input.tracks,
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
        eventSchedulingAnchor: input.eventSchedulingAnchor,
        soundingAtRelocation: input.soundingAtRelocation,
        clock: input.clock,
        isCurrent: input.isCurrent,
        readTrackPlaybackFacts,
    });
    const storedControllers = createMidiStoredControllerWindow({
        midiState: input.midiState,
        tracks: input.tracks,
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
        busTrackIds: input.busTrackIds,
        preFaderSidechainSourceIds: input.preFaderSidechainSourceIds,
        opensAtRelocation: input.opensAtRelocation,
        clock: input.clock,
        isCurrent: input.isCurrent,
        postHeldNoteExpression: expressions.postHeldNoteExpression,
    });
    expressions.carrySoundingNotes();
    const synthAutomation = createSynthAutomationWindow({
        voice: input.voice,
        tracks: input.tracks,
        lanes: input.automationLanes,
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
        eventSchedulingAnchor: input.eventSchedulingAnchor,
        sampleFrameAtBeatOnTrack: input.clock.sampleFrameAtBeatOnTrack,
        beatAtFrameOnTrack: input.clock.beatAtFrameOnTrack,
    });
    // Before any track is skipped: a muted, gapped or frozen track still has its voices sounding.
    synthAutomation.advanceHeldVoices(input.isCurrent);
    return { expressions, storedControllers, synthAutomation };
}

function midiWindowFloorsToWindowStart(input: CreateMidiWindowContextInput): boolean {
    // The frozen path's window floor (#4784) binds on the same emissions the
    // audio-clip twin's does — a wrap handover or a landing, where the window
    // opens at a boundary the playhead stands at or behind — never on a
    // steady-state window, whose first beat sits a look-ahead ahead of the
    // playhead and would hold a late join silent. A frozen track first becoming
    // schedulable mid-handover floors too: the playhead sits below loopStart
    // while a seam is pending or just recorded.
    return (
        input.fromBeat <= input.accumulatedPosition ||
        (input.transport.isLooping === true && input.fromBeat === input.transport.loopStart) ||
        (input.transport.isLooping === true &&
            input.accumulatedPosition < input.transport.loopStart &&
            (schedulerSession.pendingSeam !== null || schedulerSession.lastLoopSeamAudioTime !== null))
    );
}

function createMidiWindowContext(input: CreateMidiWindowContextInput): MidiTrackWindowContext | null {
    const tracks = trackStore.value?.tracks;
    const midiState = midiStore.value;
    if (!tracks || !midiState) {
        return null;
    }
    const voice = builtinSynthVoice.read('scheduleMidiNotes');

    const floorsToWindowStart = midiWindowFloorsToWindowStart(input);
    const changes = tempoMapStore.value?.changes ?? [];
    const automationLanes = automationStore.value?.lanes ?? [];
    // #4924 — a segment re-anchored behind its owning window is stale when its
    // audible onset, not its raw beat, is behind the event clock. Positive
    // compensation can put that onset in the future even when the raw beat has
    // passed; the per-note gate below compares both on the same compensated
    // clock as the actual emission. `BEAT_EPSILON` absorbs the wrap re-anchor's
    // modulo round-trip noise, so a landing on the clock reads as due.
    //
    // A continuing window the scheduler admitted overdue opens behind the
    // clock and still plays what it owns late; only content landing behind the
    // window start is stale there. A relocation opens at its destination, so
    // the clock alone decides. The independent raw floor still drops material
    // beyond the clip/groove ownership reach.
    let clockFloorBeat = Math.min(input.accumulatedPosition, input.fromBeat);
    if (input.opensAtRelocation) {
        clockFloorBeat = input.accumulatedPosition;
    }
    const rawSegmentFloorBeat = input.fromBeat - MAX_GROOVE_STAGE_DISPLACEMENT_BEATS - BEAT_EPSILON;
    // #4591 — the MIDI twin of scheduleAudioClips' cue-send rule: the strip's
    // mute sits downstream of the pre-fader tap, so a muted MIDI track still
    // feeds its pre-fader (cue) sends, and the offline mixdown schedules those
    // tracks (`resolveOfflineMixAudibility`). Skipping every muted track here
    // left its bus silent live while the export played the return. A
    // post-fader send dies with the mute and a send to a bus that no longer
    // exists reaches nothing, so both stay skipped, as the audio twin skips
    // them.
    const busTrackIds = collectEnabledBusIds(tracks);
    const preFaderSidechainSourceIds = collectPreFaderSidechainSourceIds(tracks);
    const clock = createMidiWindowClock({
        changes,
        transport: input.transport,
        accumulatedPosition: input.accumulatedPosition,
        eventSchedulingAnchor: input.eventSchedulingAnchor,
    });
    const services = createMidiWindowServices({
        tracks,
        midiState,
        voice,
        automationLanes,
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
        eventSchedulingAnchor: input.eventSchedulingAnchor,
        opensAtRelocation: input.opensAtRelocation,
        soundingAtRelocation: input.soundingAtRelocation,
        clock,
        isCurrent: input.isCurrent,
        busTrackIds,
        preFaderSidechainSourceIds,
    });
    return {
        midiState,
        tracks,
        changes,
        transport: input.transport,
        automationLanes,
        fromBeat: input.fromBeat,
        toBeat: input.toBeat,
        accumulatedPosition: input.accumulatedPosition,
        currentTempo: input.currentTempo,
        clockFloorBeat,
        rawSegmentFloorBeat,
        eventSchedulingAnchor: input.eventSchedulingAnchor,
        opensAtRelocation: input.opensAtRelocation,
        floorsToWindowStart,
        scheduledFrozenTracks: input.scheduledFrozenTracks,
        activeAudioSources: input.activeAudioSources,
        initialSchedulingAnchor: input.initialSchedulingAnchor,
        preparedInitialWindow: input.preparedInitialWindow,
        cancellation: input.cancellation,
        isCurrent: input.isCurrent,
        midiFxWindow: input.midiFxWindow,
        voice,
        onTrackComplete: input.onTrackComplete,
        clock,
        storedControllers: services.storedControllers,
        expressions: services.expressions,
        synthAutomation: services.synthAutomation,
    };
}

function acceptsPreparedInitialWindow(
    preparedInitialWindow: PreparedInitialMidiWindow | undefined,
    fromBeat: number,
    toBeat: number,
    isCurrent: () => boolean
): boolean {
    if (preparedInitialWindow && !isCurrent()) {
        return false;
    }
    if (
        preparedInitialWindow &&
        (preparedInitialWindow.fromBeat !== fromBeat || preparedInitialWindow.toBeat !== toBeat)
    ) {
        throw new Error('Prepared MIDI window does not match the initial emission');
    }
    return true;
}

/**
 * Emit every MIDI event whose start beat falls in the half-open window
 * `[fromBeat, toBeat)`.
 *
 * `fromBeat` is the scheduler's monotonic high-water mark: the transport passes
 * `schedulerSession.lastScheduledBeat`, which is exactly where the previous
 * window ended, so a note already emitted can never be emitted twice.
 *
 * `opensAtRelocation` marks a window whose `fromBeat` is where already-rolling
 * playback was just relocated to (a loop wrap, a follow-action jump), not the
 * continuation of the previous window. It additionally restores every stored
 * controller to the value in force at `fromBeat` and lifts those left engaged
 * that nothing is in force for there, at the frame `fromBeat` lands on.
 *
 * `eventSchedulingAnchor` is the time `accumulatedPosition` stands for, retained
 * across buffer preparation and MIDI awaits. It is separate from the initial-only
 * buffer anchor so rolling frozen sources keep their existing head and floor clocks.
 *
 * A transport start or a user seek is not a relocation in this sense. A track that
 * schedules again after a track or clip mute withheld its stored controllers gets
 * the same restore in that window.
 */
export async function scheduleMidiNotes(
    fromBeat: number,
    toBeat: number,
    accumulatedPosition: number,
    scheduledFrozenTracks: Set<string>,
    activeAudioSources: AudioBufferSourceNode[],
    transport: TransportState,
    currentTempo: number,
    cancellation?: SchedulerCancellation,
    opensAtRelocation = false,
    preparedInitialWindow?: PreparedInitialMidiWindow,
    initialSchedulingAnchor?: number,
    eventSchedulingAnchor = initialSchedulingAnchor,
    onTrackComplete?: (trackId: string) => void
): Promise<void> {
    const midiFxWindow = trackMidiFxWindow(fromBeat, toBeat);
    function isCurrent(): boolean {
        return (cancellation?.isCurrent() ?? true) && (preparedInitialWindow?.isCurrent() ?? true);
    }
    if (!acceptsPreparedInitialWindow(preparedInitialWindow, fromBeat, toBeat, isCurrent)) {
        return;
    }
    // A relocation is not a continuation: the changes a note's own curves parked belong to the pass it
    // leaves, and must not bend the notes the next pass starts at their pitch. A relocation that silences
    // the notes (a late wrap, a jump, an edit) has forgotten the registry before this window; the
    // scheduled seam leaves them sounding, so the ones that follow the channel bend are carried into the
    // pass this window opens (`carrySoundingNotes`), on every track whatever its window does.
    let soundingAtRelocation: ReturnType<typeof detachSoundingNoteExpression> | undefined;
    if (opensAtRelocation) {
        soundingAtRelocation = detachSoundingNoteExpression();
    }
    const context = createMidiWindowContext({
        midiFxWindow,
        fromBeat,
        toBeat,
        accumulatedPosition,
        transport,
        currentTempo,
        scheduledFrozenTracks,
        activeAudioSources,
        initialSchedulingAnchor,
        eventSchedulingAnchor,
        opensAtRelocation,
        preparedInitialWindow,
        cancellation,
        onTrackComplete,
        isCurrent,
        soundingAtRelocation,
    });
    if (!context) {
        return;
    }
    for (const track of context.tracks) {
        if (!isCurrent()) {
            return;
        }
        if (track.kind !== 'midi') {
            continue;
        }
        const keepGoing = await scheduleMidiTrackWindow(context, track);
        if (!keepGoing) {
            return;
        }
    }
    context.storedControllers.releaseUnrestored();
}
