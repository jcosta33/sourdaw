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

function activeOutputNoteKey(trackId: string, channel: number, note: number): string {
    return `${trackId}\u0000${channel}\u0000${note}`;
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

    const notesByTrack = new Map<string, Array<{ channel: number; note: number }>>();
    for (const activeNote of activeOutputNotes.values()) {
        if (activeNote.generation !== generation) {
            continue;
        }
        const notes = notesByTrack.get(activeNote.trackId) ?? [];
        const voiceCount = resolveActiveOutputVoiceCount(activeNote.voiceCount);
        for (let voice = 0; voice < voiceCount; voice++) {
            notes.push({ channel: activeNote.channel, note: activeNote.note });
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
        const key = activeOutputNoteKey(trackId, channel, note);
        if (event.kind.type === 'noteOn' && event.kind.velocity > 0) {
            attackOutputVoice(session, key, { generation, trackId, channel, note });
        } else {
            releaseOutputVoice(session, key, generation);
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
            const key = activeOutputNoteKey(payload.trackId, noteOff.channel, noteOff.note);
            releaseOutputVoice(session, key, generation);
        }
    }
}
