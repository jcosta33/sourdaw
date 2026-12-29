import { logger } from '#/infra/logger/appLogger';

import {
    yeastRuntimeSession as session,
    type ActiveOutputNote,
    type YeastRuntimeSession,
} from './yeastRuntimeSession';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent } from '../models/MidiEvent';

type OutputNoteState = Pick<
    YeastRuntimeSession,
    | 'generation'
    | 'activeOutputNotes'
    | 'activeOutputVoiceCount'
    | 'onNotesOff'
    | 'pendingNotesOff'
    | 'onOutputPanic'
    | 'pendingOutputPanic'
>;

const MAX_ACTIVE_OUTPUT_VOICES = 4096;

function activeOutputNoteKey(trackId: string, channel: number, note: number, noteInstanceId?: string): string {
    const base = `${trackId}\u0000${channel}\u0000${note}`;
    if (noteInstanceId === undefined) {
        return base;
    }
    return JSON.stringify([trackId, channel, note, noteInstanceId]);
}

function emitNotesOff(session: OutputNoteState, notesOff: YeastNotesOffPayload[]): void {
    if (notesOff.length === 0) {
        return;
    }
    const handler = session.onNotesOff;
    if (!handler) {
        session.pendingNotesOff.push(...notesOff);
        return;
    }
    try {
        handler(notesOff);
    } catch (error: unknown) {
        logger.warn('[Yeast] Host note-off settlement failed:', error);
    }
}

function flushPendingNotesOff(session: OutputNoteState): void {
    const handler = session.onNotesOff;
    if (!handler || session.pendingNotesOff.length === 0) {
        return;
    }
    const pendingNotesOff = session.pendingNotesOff;
    session.pendingNotesOff = [];
    try {
        handler(pendingNotesOff);
    } catch (error: unknown) {
        logger.warn('[Yeast] Deferred host note-off settlement failed:', error);
    }
}

function resolveActiveOutputVoiceCount(voiceCount: number): number {
    if (!Number.isSafeInteger(voiceCount) || voiceCount < 1) {
        return 1;
    }
    return Math.min(voiceCount, MAX_ACTIVE_OUTPUT_VOICES);
}

function collectActiveOutputNotes(
    session: OutputNoteState,
    generation: number,
    sampleFrame?: number
): YeastNotesOffPayload[] {
    const activeOutputNotes = session.activeOutputNotes;
    if (!(activeOutputNotes instanceof Map) || activeOutputNotes.size === 0) {
        session.activeOutputNotes = new Map();
        session.activeOutputVoiceCount = 0;
        return [];
    }

    const notesByTrack = new Map<string, YeastNotesOffPayload['noteOffs']>();
    for (const activeNote of activeOutputNotes.values()) {
        if (activeNote.generation !== generation) {
            continue;
        }
        const notes = notesByTrack.get(activeNote.trackId) ?? [];
        const voiceCount = resolveActiveOutputVoiceCount(activeNote.voiceCount);
        for (let voice = 0; voice < voiceCount; voice++) {
            const identity: YeastNotesOffPayload['noteOffs'][number] = {
                channel: activeNote.channel,
                note: activeNote.note,
            };
            if (activeNote.noteInstanceId !== undefined) {
                identity.noteInstanceId = activeNote.noteInstanceId;
            }
            if (sampleFrame !== undefined && Number.isFinite(sampleFrame)) {
                identity.sampleFrame = sampleFrame;
            }
            notes.push(identity);
        }
        notesByTrack.set(activeNote.trackId, notes);
    }
    session.activeOutputNotes = new Map();
    session.activeOutputVoiceCount = 0;
    return Array.from(notesByTrack, ([trackId, noteOffs]) => ({ trackId, noteOffs }));
}

function settleActiveOutputNotes(session: OutputNoteState, generation: number): boolean {
    const notesOff = collectActiveOutputNotes(session, generation);
    emitNotesOff(session, notesOff);
    return notesOff.length > 0;
}

function flushPendingOutputPanic(session: OutputNoteState): void {
    if (!session.pendingOutputPanic || !session.onOutputPanic) {
        return;
    }
    const onOutputPanic = session.onOutputPanic;
    session.pendingOutputPanic = false;
    try {
        onOutputPanic();
    } catch (error: unknown) {
        logger.warn('[Yeast] Host output panic failed:', error);
    }
}

function requestOutputPanic(session: OutputNoteState): void {
    session.pendingOutputPanic = true;
    flushPendingOutputPanic(session);
}

function settleRuntimeOutputNotes(session: OutputNoteState, generation: number): void {
    if (settleActiveOutputNotes(session, generation)) {
        requestOutputPanic(session);
    }
}

function releaseOutputVoice(session: OutputNoteState, key: string, generation: number): boolean {
    const activeNote = session.activeOutputNotes.get(key);
    if (activeNote?.generation !== generation) {
        return false;
    }
    activeNote.voiceCount -= 1;
    session.activeOutputVoiceCount = Math.max(0, session.activeOutputVoiceCount - 1);
    if (activeNote.voiceCount === 0) {
        session.activeOutputNotes.delete(key);
    }
    return true;
}

function attackOutputVoice(session: OutputNoteState, key: string, note: Omit<ActiveOutputNote, 'voiceCount'>): void {
    const activeNote = session.activeOutputNotes.get(key);
    if (note.noteInstanceId !== undefined && activeNote?.generation === note.generation) {
        return;
    }

    if (session.activeOutputVoiceCount >= MAX_ACTIVE_OUTPUT_VOICES) {
        throw new Error(`Yeast active output voice capacity exceeded (${MAX_ACTIVE_OUTPUT_VOICES})`);
    }
    if (activeNote?.generation === note.generation) {
        activeNote.voiceCount += 1;
    } else {
        session.activeOutputNotes.set(key, { ...note, voiceCount: 1 });
    }
    session.activeOutputVoiceCount += 1;
}

function recordAcceptedOutputNotes(
    session: OutputNoteState,
    events: readonly MidiEvent[],
    generation: number,
    fallbackTrackId: string
): void {
    if (session.generation !== generation) {
        return;
    }
    for (const event of events) {
        if (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff') {
            continue;
        }
        const trackId = event.trackId ?? fallbackTrackId;
        const { channel, note } = event.kind;
        const key = activeOutputNoteKey(trackId, channel, note, event.noteInstanceId);
        if (event.kind.type === 'noteOn' && event.kind.velocity > 0) {
            const identity = { generation, trackId, channel, note, noteInstanceId: event.noteInstanceId };
            attackOutputVoice(session, key, identity);
        } else {
            releaseOutputVoice(session, key, generation);
        }
    }
}

function recordWorkerNotesOff(
    session: OutputNoteState,
    notesOff: readonly YeastNotesOffPayload[],
    generation: number
): YeastNotesOffPayload[] {
    const consumedPayloads: YeastNotesOffPayload[] = [];
    if (session.generation !== generation) {
        return consumedPayloads;
    }
    for (const payload of notesOff) {
        const consumedNoteOffs: YeastNotesOffPayload['noteOffs'] = [];
        for (const noteOff of payload.noteOffs) {
            const key = activeOutputNoteKey(payload.trackId, noteOff.channel, noteOff.note, noteOff.noteInstanceId);
            if (releaseOutputVoice(session, key, generation)) {
                consumedNoteOffs.push(noteOff);
            }
        }
        if (consumedNoteOffs.length === 0) {
            continue;
        }
        if (consumedNoteOffs.length === payload.noteOffs.length) {
            consumedPayloads.push(payload);
        } else {
            consumedPayloads.push({ trackId: payload.trackId, noteOffs: consumedNoteOffs });
        }
    }
    return consumedPayloads;
}

type StaleReleaseCollection = {
    session: OutputNoteState;
    generation: number;
    fallbackTrackId: string;
    byTrack: Map<string, YeastNotesOffPayload['noteOffs']>;
    consumed: Map<string, number>;
};

function staleReleaseCount(state: StaleReleaseCollection, key: string): number | undefined {
    const active = state.session.activeOutputNotes.get(key);
    if (!active || active.generation !== state.generation) {
        return undefined;
    }
    const count = state.consumed.get(key) ?? 0;
    if (count >= resolveActiveOutputVoiceCount(active.voiceCount)) {
        return undefined;
    }
    return count;
}

function collectStaleRelease(state: StaleReleaseCollection, event: MidiEvent): void {
    if (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff') {
        return;
    }
    const trackId = event.trackId ?? state.fallbackTrackId;
    const key = activeOutputNoteKey(trackId, event.kind.channel, event.kind.note, event.noteInstanceId);
    if (event.kind.type === 'noteOn' && event.kind.velocity > 0) {
        return;
    }
    const count = staleReleaseCount(state, key);
    if (count === undefined) {
        return;
    }
    const off: YeastNotesOffPayload['noteOffs'][number] = { channel: event.kind.channel, note: event.kind.note };
    if (event.noteInstanceId !== undefined) {
        off.noteInstanceId = event.noteInstanceId;
    }
    if (Number.isFinite(event.timeSamples)) {
        off.sampleFrame = event.timeSamples;
    }
    const notes = state.byTrack.get(trackId) ?? [];
    notes.push(off);
    state.byTrack.set(trackId, notes);
    state.consumed.set(key, count + 1);
}

function reconcileStaleReleases(
    session: OutputNoteState,
    events: readonly MidiEvent[],
    generation: number,
    options: { prepared: boolean; fallbackTrackId: string }
): void {
    const { prepared, fallbackTrackId } = options;
    if (prepared || session.generation !== generation) {
        return;
    }
    const state: StaleReleaseCollection = {
        session,
        generation,
        fallbackTrackId,
        byTrack: new Map(),
        consumed: new Map(),
    };
    for (const event of events) {
        collectStaleRelease(state, event);
    }
    const payload = Array.from(state.byTrack, ([trackId, noteOffs]) => ({ trackId, noteOffs }));
    for (const [key, count] of state.consumed) {
        for (let index = 0; index < count; index++) {
            releaseOutputVoice(session, key, generation);
        }
    }
    emitNotesOff(session, payload);
}

function setYeastRuntimeNotesOffHandler(handler: (notesOff: YeastNotesOffPayload[]) => void): void {
    session.onNotesOff = handler;
    flushPendingNotesOff(session);
}

function setYeastRuntimeOutputPanicHandler(handler: () => void): void {
    session.onOutputPanic = handler;
    flushPendingOutputPanic(session);
}

export {
    collectActiveOutputNotes,
    emitNotesOff,
    recordAcceptedOutputNotes,
    reconcileStaleReleases,
    recordWorkerNotesOff,
    setYeastRuntimeNotesOffHandler,
    setYeastRuntimeOutputPanicHandler,
    settleRuntimeOutputNotes,
    flushPendingNotesOff,
    flushPendingOutputPanic,
};
