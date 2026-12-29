import { loopPassSourceInstanceId } from '#/utils/loopPassNoteSegments';

import { samplesToBeat, type TempoChange } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';

import { type LiveMidiProcessorEvent } from './liveMidiProcessor';
import { type LiveYeastIteration, type LiveYeastNote } from './liveYeastNoteContract';

type LiveNoteOnKind = Extract<LiveMidiProcessorEvent['kind'], { type: 'noteOn' }>;
type LiveNoteOffKind = Extract<LiveMidiProcessorEvent['kind'], { type: 'noteOff' }>;
type LiveNoteKind = LiveNoteOnKind | LiveNoteOffKind;

type PendingLiveYeastNote = {
    indices: number[];
    cursor: number;
};

type PendingIdentifiedLiveYeastNote = {
    notes: LiveYeastNote[];
    index: number;
};

type LiveYeastEventTarget = {
    iteration: LiveYeastIteration | undefined;
    noteKey: string;
    targetNotes: LiveYeastNote[];
};

export type AssembleLiveYeastNotesInput = {
    trackId: string;
    iterations: readonly LiveYeastIteration[];
    processedEvents: readonly LiveMidiProcessorEvent[];
    changes: readonly TempoChange[];
    transport: TransportState;
    sampleRate: number;
    routeLineage?: ReadonlyMap<string, LiveYeastIteration>;
    headCutBeatsByInstance: ReadonlyMap<string, number>;
    sequencerGroovedInstances: ReadonlySet<string>;
};

export type AssembledLiveYeastNotes = {
    notesByRoute: Map<string, LiveYeastNote[]>;
    generatedNotes: LiveYeastNote[];
    processedEventsByNoteId: Map<string, LiveMidiProcessorEvent[]>;
};

type LiveYeastAssemblyState = {
    trackId: string;
    changes: readonly TempoChange[];
    transport: TransportState;
    sampleRate: number;
    routeLineage: ReadonlyMap<string, LiveYeastIteration> | undefined;
    headCutBeatsByInstance: ReadonlyMap<string, number>;
    sequencerGroovedInstances: ReadonlySet<string>;
    iterationsByRoute: ReadonlyMap<string, LiveYeastIteration>;
    notesByRoute: Map<string, LiveYeastNote[]>;
    generatedNotes: LiveYeastNote[];
    pendingByRouteAndPitch: Map<string, PendingLiveYeastNote>;
    pendingByInstance: Map<string, PendingIdentifiedLiveYeastNote>;
    processedEventsByNoteId: Map<string, LiveMidiProcessorEvent[]>;
};

function createAssemblyState(input: AssembleLiveYeastNotesInput): LiveYeastAssemblyState {
    return {
        trackId: input.trackId,
        changes: input.changes,
        transport: input.transport,
        sampleRate: input.sampleRate,
        routeLineage: input.routeLineage,
        headCutBeatsByInstance: input.headCutBeatsByInstance,
        sequencerGroovedInstances: input.sequencerGroovedInstances,
        iterationsByRoute: new Map(input.iterations.map((iteration) => [iteration.routeId, iteration])),
        notesByRoute: new Map(),
        generatedNotes: [],
        pendingByRouteAndPitch: new Map(),
        pendingByInstance: new Map(),
        processedEventsByNoteId: new Map(),
    };
}

function orderedProcessedEvents(processedEvents: readonly LiveMidiProcessorEvent[]): {
    event: LiveMidiProcessorEvent;
    ordinal: number;
}[] {
    const orderedEvents = processedEvents.map((event, ordinal) => ({ event, ordinal }));
    orderedEvents.sort(
        (alpha, beta) => alpha.event.timeSamples - beta.event.timeSamples || alpha.ordinal - beta.ordinal
    );
    return orderedEvents;
}

function resolveEventTarget(
    state: LiveYeastAssemblyState,
    event: LiveMidiProcessorEvent,
    kind: LiveNoteKind
): LiveYeastEventTarget {
    let iteration: LiveYeastIteration | undefined;
    if (event.trackId) {
        iteration = state.routeLineage?.get(event.trackId) ?? state.iterationsByRoute.get(event.trackId);
    }
    const routeId = iteration?.routeId ?? state.trackId;
    const noteKey = `${routeId}:${kind.channel}:${kind.note}`;
    let targetNotes: LiveYeastNote[];
    if (iteration) {
        const existing = state.notesByRoute.get(routeId);
        if (existing) {
            targetNotes = existing;
        } else {
            targetNotes = [];
            state.notesByRoute.set(routeId, targetNotes);
        }
    } else {
        targetNotes = state.generatedNotes;
    }
    return { iteration, noteKey, targetNotes };
}

function resolveLiveYeastTemplate(
    state: LiveYeastAssemblyState,
    event: LiveMidiProcessorEvent,
    iteration: LiveYeastIteration | undefined
): { template: LiveYeastNote; identifiedTemplate: LiveYeastNote | undefined } {
    let sourceInstanceId: string | undefined;
    if (event.noteInstanceId) {
        sourceInstanceId = loopPassSourceInstanceId(event.noteInstanceId);
    }
    const identifiedTemplate = iteration?.sourceNotes.find(
        (sourceNote) => `${iteration.routeId}:${sourceNote.id}` === sourceInstanceId
    );
    // #4655 — the event time is already the audible beat; the offset was applied
    // once at ownership above and must not be subtracted again here. A note
    // Yeast generates has no recorded curve of its own; it borrows the first
    // source note's scalars above, but never that note's curves.
    const template: LiveYeastNote = identifiedTemplate ??
        iteration?.sourceNotes[0] ?? {
            id: iteration?.clipId ?? state.trackId,
            pitch: 60,
            startBeat: 0,
            duration: 0,
            velocity: 100,
            probability: 100,
        };
    return { template, identifiedTemplate };
}

function registerDraftNote(
    state: LiveYeastAssemblyState,
    event: LiveMidiProcessorEvent,
    noteKey: string,
    targetNotes: LiveYeastNote[]
): void {
    const noteIndex = targetNotes.length;
    if (event.noteInstanceId) {
        state.pendingByInstance.set(event.noteInstanceId, { notes: targetNotes, index: noteIndex });
        return;
    }
    const pending = state.pendingByRouteAndPitch.get(noteKey) ?? { indices: [], cursor: 0 };
    pending.indices.push(noteIndex);
    state.pendingByRouteAndPitch.set(noteKey, pending);
}

function handleNoteOn(
    state: LiveYeastAssemblyState,
    event: LiveMidiProcessorEvent,
    kind: LiveNoteOnKind,
    ordinal: number
): void {
    const { iteration, noteKey, targetNotes } = resolveEventTarget(state, event, kind);
    const { template, identifiedTemplate } = resolveLiveYeastTemplate(state, event, iteration);
    const eventPpq =
        event.timePpq ?? samplesToBeat(state.changes, event.timeSamples, state.transport.tempo, state.sampleRate);
    let duration = 0.25;
    if (iteration) {
        duration = template.duration;
    }
    if (event.durationSamples !== undefined) {
        const endPpq = samplesToBeat(
            state.changes,
            event.timeSamples + Math.max(0, event.durationSamples),
            state.transport.tempo,
            state.sampleRate
        );
        duration = Math.max(0, endPpq - eventPpq);
    }
    registerDraftNote(state, event, noteKey, targetNotes);
    const outputNote: LiveYeastNote = {
        ...template,
        expression: identifiedTemplate?.expression,
        id: `${template.id}:yeast:${kind.note}:${event.timeSamples}:${ordinal}`,
        sourceEventId: event.sourceEventId,
        noteInstanceId: event.noteInstanceId,
        pitch: kind.note,
        velocity: kind.velocity,
        startBeat: eventPpq,
        duration,
    };
    state.processedEventsByNoteId.set(outputNote.id, [event]);
    if (event.noteInstanceId) {
        const headCutBeats = state.headCutBeatsByInstance.get(event.noteInstanceId);
        if (headCutBeats !== undefined) {
            outputNote.beatsIntoNote = headCutBeats;
        }
    }
    if (event.noteInstanceId !== undefined && state.sequencerGroovedInstances.has(event.noteInstanceId)) {
        outputNote.sequencerGrooveApplied = true;
    }
    targetNotes.push(outputNote);
}

function requireLiveYeastNote(notes: readonly LiveYeastNote[], index: number): LiveYeastNote {
    const note = notes[index];
    if (!note) {
        throw new Error('Live Yeast note-off references a note-on that was never registered');
    }
    return note;
}

function takePendingNoteIndex(pending: PendingLiveYeastNote): number {
    const noteIndex = pending.indices[pending.cursor];
    pending.cursor += 1;
    if (noteIndex === undefined) {
        throw new Error('Live Yeast note-off references a missing pending note');
    }
    return noteIndex;
}

function handleNoteOff(state: LiveYeastAssemblyState, event: LiveMidiProcessorEvent, kind: LiveNoteOffKind): void {
    const { noteKey, targetNotes } = resolveEventTarget(state, event, kind);
    let noteTarget = targetNotes;
    let noteIndex: number;
    if (event.noteInstanceId) {
        const pending = state.pendingByInstance.get(event.noteInstanceId);
        if (!pending) {
            return;
        }
        state.pendingByInstance.delete(event.noteInstanceId);
        noteTarget = pending.notes;
        noteIndex = pending.index;
    } else {
        const pending = state.pendingByRouteAndPitch.get(noteKey);
        if (!pending || pending.cursor >= pending.indices.length) {
            return;
        }
        noteIndex = takePendingNoteIndex(pending);
    }
    const note = requireLiveYeastNote(noteTarget, noteIndex);
    state.processedEventsByNoteId.get(note.id)?.push(event);
    const eventPpq =
        event.timePpq ?? samplesToBeat(state.changes, event.timeSamples, state.transport.tempo, state.sampleRate);
    noteTarget[noteIndex] = {
        ...note,
        duration: Math.max(0, eventPpq - note.startBeat),
    };
}

export function assembleLiveYeastNotes(input: AssembleLiveYeastNotesInput): AssembledLiveYeastNotes {
    const state = createAssemblyState(input);
    for (const { event, ordinal } of orderedProcessedEvents(input.processedEvents)) {
        const kind = event.kind;
        if (kind.type === 'noteOn') {
            handleNoteOn(state, event, kind, ordinal);
            continue;
        }
        if (kind.type === 'noteOff') {
            handleNoteOff(state, event, kind);
        }
    }
    return {
        notesByRoute: state.notesByRoute,
        generatedNotes: state.generatedNotes,
        processedEventsByNoteId: state.processedEventsByNoteId,
    };
}
