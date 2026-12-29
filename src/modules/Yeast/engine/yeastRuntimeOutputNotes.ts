import { logger } from '#/infra/logger/appLogger';

import { yeastRuntimeSession as session } from './yeastRuntimeSession';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent } from '../models/MidiEvent';

const MAX_ACTIVE_OUTPUT_VOICES = 4096;

function activeOutputNoteKey(trackId: string, channel: number, note: number): string {
    return `${trackId}\u0000${channel}\u0000${note}`;
}

function emitNotesOff(notesOff: YeastNotesOffPayload[]): void {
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

function flushPendingNotesOff(): void {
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

function collectActiveOutputNotes(generation: number): YeastNotesOffPayload[] {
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

function settleActiveOutputNotes(generation: number): boolean {
    const notesOff = collectActiveOutputNotes(generation);
    emitNotesOff(notesOff);
    return notesOff.length > 0;
}

function flushPendingOutputPanic(): void {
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

function requestOutputPanic(): void {
    session.pendingOutputPanic = true;
    flushPendingOutputPanic();
}

function settleRuntimeOutputNotes(generation: number): void {
    if (settleActiveOutputNotes(generation)) {
        requestOutputPanic();
    }
}

function startActiveOutputNote(input: { generation: number; trackId: string; channel: number; note: number }): void {
    const { generation, trackId, channel, note } = input;
    const key = activeOutputNoteKey(trackId, channel, note);
    if (session.activeOutputVoiceCount >= MAX_ACTIVE_OUTPUT_VOICES) {
        throw new Error(`Yeast active output voice capacity exceeded (${MAX_ACTIVE_OUTPUT_VOICES})`);
    }
    const activeNote = session.activeOutputNotes.get(key);
    if (activeNote?.generation === generation) {
        activeNote.voiceCount += 1;
    } else {
        session.activeOutputNotes.set(key, { generation, trackId, channel, note, voiceCount: 1 });
    }
    session.activeOutputVoiceCount += 1;
}

function releaseActiveOutputNote(key: string, generation: number): void {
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

function recordAcceptedOutputNote(event: MidiEvent, generation: number, fallbackTrackId: string): void {
    const kind = event.kind;
    if (kind.type !== 'noteOn' && kind.type !== 'noteOff') {
        return;
    }
    const trackId = event.trackId ?? fallbackTrackId;
    const key = activeOutputNoteKey(trackId, kind.channel, kind.note);
    if (kind.type === 'noteOn' && kind.velocity > 0) {
        startActiveOutputNote({ generation, trackId, channel: kind.channel, note: kind.note });
        return;
    }
    releaseActiveOutputNote(key, generation);
}

function recordAcceptedOutputNotes(events: readonly MidiEvent[], generation: number, fallbackTrackId: string): void {
    if (session.generation !== generation) {
        return;
    }
    for (const event of events) {
        recordAcceptedOutputNote(event, generation, fallbackTrackId);
    }
}

function recordWorkerNotesOff(notesOff: readonly YeastNotesOffPayload[], generation: number): void {
    if (session.generation !== generation) {
        return;
    }
    for (const payload of notesOff) {
        for (const noteOff of payload.noteOffs) {
            const key = activeOutputNoteKey(payload.trackId, noteOff.channel, noteOff.note);
            const activeNote = session.activeOutputNotes.get(key);
            if (activeNote?.generation === generation) {
                activeNote.voiceCount -= 1;
                session.activeOutputVoiceCount = Math.max(0, session.activeOutputVoiceCount - 1);
                if (activeNote.voiceCount === 0) {
                    session.activeOutputNotes.delete(key);
                }
            }
        }
    }
}

function setYeastRuntimeNotesOffHandler(handler: (notesOff: YeastNotesOffPayload[]) => void): void {
    session.onNotesOff = handler;
    flushPendingNotesOff();
}

function setYeastRuntimeOutputPanicHandler(handler: () => void): void {
    session.onOutputPanic = handler;
    flushPendingOutputPanic();
}

export {
    collectActiveOutputNotes,
    emitNotesOff,
    recordAcceptedOutputNotes,
    recordWorkerNotesOff,
    setYeastRuntimeNotesOffHandler,
    setYeastRuntimeOutputPanicHandler,
    settleRuntimeOutputNotes,
};
