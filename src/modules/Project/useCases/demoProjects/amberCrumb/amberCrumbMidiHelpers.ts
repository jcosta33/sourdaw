import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import { BEATS_PER_BAR, SECTION, TOTAL_BEATS } from './amberCrumbConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiStoreState } from '#/modules/MIDI/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';

export type NotesByClipId = MidiStoreState['notesByClipId'];

export type ClipSpan = {
    startBeat: number;
    endBeat: number;
};

export type ScoredNote = {
    offset: number;
    duration: number;
    pitch: number;
    velocity: number;
};

export type BarWriter = (barIndex: number, relativeStart: number, absoluteStart: number) => MidiNote[];

type GrooveSpan = {
    name: string;
    startBeat: number;
    endBeat: number;
};

type EntryAtInput<TValue> = {
    values: readonly TValue[];
    index: number;
    label: string;
};

type HitInput = {
    pitch: number;
    beat: number;
    duration: number;
    velocity: number;
};

type AddClipInput = {
    track: Track;
    name: string;
    startBeat: number;
    endBeat: number;
    notes: readonly MidiNote[];
    notesByClipId: NotesByClipId;
};

type AddBarSectionInput = {
    track: Track;
    name: string;
    span: ClipSpan;
    notesByClipId: NotesByClipId;
    writeBar: BarWriter;
};

type AddScoredClipInput = {
    track: Track;
    name: string;
    span: ClipSpan;
    events: readonly ScoredNote[];
    notesByClipId: NotesByClipId;
};

export const GROOVE = [
    { name: 'Dusty Pocket', startBeat: SECTION.pocketA, endBeat: SECTION.lanternHook },
    { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
    { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
] as const;

function entryAt<TValue>(input: EntryAtInput<TValue>): TValue {
    const value = input.values[input.index];
    if (value === undefined) {
        throw new Error(`Amber Crumb is missing ${input.label} at index ${input.index}`);
    }
    return value;
}

function hit(input: HitInput): MidiNote {
    return note(input.pitch, input.beat, input.duration, input.velocity);
}

function eventsToNotes(events: readonly ScoredNote[], origin: number): MidiNote[] {
    return events.map((event) =>
        hit({ pitch: event.pitch, beat: origin + event.offset, duration: event.duration, velocity: event.velocity })
    );
}

function bars(span: ClipSpan, writeBar: BarWriter): MidiNote[] {
    const notes: MidiNote[] = [];
    let barIndex = 0;
    for (let absoluteStart = span.startBeat; absoluteStart < span.endBeat; absoluteStart += BEATS_PER_BAR) {
        notes.push(...writeBar(barIndex, absoluteStart - span.startBeat, absoluteStart));
        barIndex += 1;
    }
    return notes;
}

function addClip(input: AddClipInput): void {
    const { track, name, startBeat, endBeat, notes, notesByClipId } = input;
    if (notes.length === 0) {
        throw new Error(`${name} has no Amber Crumb performance`);
    }
    if (startBeat < 0 || endBeat <= startBeat || endBeat > TOTAL_BEATS) {
        throw new Error(`${name} sits outside the Amber Crumb arrangement`);
    }
    const clipLength = endBeat - startBeat;
    for (const midiNote of notes) {
        if (midiNote.startBeat < 0 || midiNote.duration <= 0 || midiNote.startBeat + midiNote.duration > clipLength) {
            throw new Error(`${name} has a note that does not fit its clip`);
        }
    }
    const clip = createMidiClip(track.id, name, startBeat, endBeat, track.color);
    track.clips = [...track.clips, clip];
    notesByClipId[clip.id] = [...notes];
}

function addBarSection(input: AddBarSectionInput): void {
    const { track, name, span, notesByClipId, writeBar } = input;
    addClip({
        track,
        name,
        startBeat: span.startBeat,
        endBeat: span.endBeat,
        notes: bars(span, writeBar),
        notesByClipId,
    });
}

function addScoredClip(input: AddScoredClipInput): void {
    const { track, name, span, events, notesByClipId } = input;
    addClip({
        track,
        name,
        startBeat: span.startBeat,
        endBeat: span.endBeat,
        notes: eventsToNotes(events, 0),
        notesByClipId,
    });
}

function addGroove(
    track: Track,
    notesByClipId: NotesByClipId,
    writeBar: BarWriter,
    spans: readonly GrooveSpan[] = GROOVE
): void {
    for (const span of spans) {
        addBarSection({ track, name: span.name, span, notesByClipId, writeBar });
    }
}

export const amberCrumbMidi = {
    entryAt,
    hit,
    eventsToNotes,
    bars,
    addClip,
    addBarSection,
    addScoredClip,
    addGroove,
} as const;
