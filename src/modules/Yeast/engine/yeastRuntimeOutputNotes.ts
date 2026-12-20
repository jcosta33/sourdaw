import { logger } from '#/infra/logger/appLogger';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent } from '../models/MidiEvent';
import type { ActiveOutputNote, YeastRuntimeSession } from './yeastRuntimeSession';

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

export function emitNotesOff(session: OutputNoteState, notesOff: YeastNotesOffPayload[]): void {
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

export function flushPendingNotesOff(session: OutputNoteState): void {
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

export function collectActiveOutputNotes(session: OutputNoteState, generation: number): YeastNotesOffPayload[] {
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

export function flushPendingOutputPanic(session: OutputNoteState): void {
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

export function settleRuntimeOutputNotes(session: OutputNoteState, generation: number): void {
    if (settleActiveOutputNotes(session, generation)) {
        requestOutputPanic(session);
    }
}

function releaseOutputVoice(session: OutputNoteState, key: string, generation: number): void {
    const activeNote = session.activeOutputNotes.get(key);
    if (activeNote?.generation !== generation) {
        return;
    }
    activeNote.voiceCount -= 1;
    session.activeOutputVoiceCount = Math.max(0, session.activeOutputVoiceCount - 1);
    if (activeNote.voiceCount === 0) {
        session.activeOutputNotes.delete(key);
    }
}

function releaseMatchingOutputVoice(session: OutputNoteState, identity: Omit<ActiveOutputNote, 'voiceCount'>): void {
    const { trackId, channel, note, generation, noteInstanceId } = identity;
    const exact = activeOutputNoteKey(trackId, channel, note, noteInstanceId);
    releaseOutputVoice(session, exact, generation);
}

function attackOutputVoice(session: OutputNoteState, key: string, note: Omit<ActiveOutputNote, 'voiceCount'>): void {
    if (session.activeOutputVoiceCount >= MAX_ACTIVE_OUTPUT_VOICES) {
        throw new Error(`Yeast active output voice capacity exceeded (${MAX_ACTIVE_OUTPUT_VOICES})`);
    }
    const activeNote = session.activeOutputNotes.get(key);
    if (activeNote?.generation === note.generation) {
        activeNote.voiceCount += 1;
    } else {
        session.activeOutputNotes.set(key, { ...note, voiceCount: 1 });
    }
    session.activeOutputVoiceCount += 1;
}

export function recordAcceptedOutputNotes(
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
            releaseMatchingOutputVoice(session, {
                trackId,
                channel,
                note,
                generation,
                noteInstanceId: event.noteInstanceId,
            });
        }
    }
}

export function recordWorkerNotesOff(
    session: OutputNoteState,
    notesOff: readonly YeastNotesOffPayload[],
    generation: number
): void {
    if (session.generation !== generation) {
        return;
    }
    for (const payload of notesOff) {
        for (const noteOff of payload.noteOffs) {
            releaseMatchingOutputVoice(session, {
                trackId: payload.trackId,
                channel: noteOff.channel,
                note: noteOff.note,
                generation,
                noteInstanceId: noteOff.noteInstanceId,
            });
        }
    }
}

type StaleReleaseCollection = {
    session: OutputNoteState;
    generation: number;
    fallbackTrackId: string;
    byTrack: Map<string, YeastNotesOffPayload['noteOffs']>;
    consumed: Map<string, number>;
};

function collectStaleRelease(state: StaleReleaseCollection, event: MidiEvent): void {
    if (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff') {
        return;
    }
    const trackId = event.trackId ?? state.fallbackTrackId;
    const key = activeOutputNoteKey(trackId, event.kind.channel, event.kind.note, event.noteInstanceId);
    if (event.kind.type === 'noteOn' && event.kind.velocity > 0) {
        return;
    }
    const active = state.session.activeOutputNotes.get(key);
    const count = state.consumed.get(key) ?? 0;
    if (
        !active ||
        active.generation !== state.generation ||
        count >= resolveActiveOutputVoiceCount(active.voiceCount)
    ) {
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

export function reconcileStaleReleases(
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
