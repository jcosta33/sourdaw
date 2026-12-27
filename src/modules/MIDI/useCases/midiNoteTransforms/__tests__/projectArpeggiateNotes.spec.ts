import { describe, expect, it } from 'vitest';

import { type MidiNote } from '../../../models/MidiNote';
import { projectArpeggiateNotes } from '../projectArpeggiateNotes';

const SOURCE_NOTES: MidiNote[] = [
    { id: 'n1', pitch: 60, startBeat: 0, duration: 2, velocity: 100, channel: 0 },
    { id: 'n2', pitch: 64, startBeat: 0, duration: 2, velocity: 90, channel: 0 },
];

const ADDED_NOTES: MidiNote[] = [{ id: 'arp-0', pitch: 60, startBeat: 0.5, duration: 0.25, velocity: 100, channel: 0 }];

function guardedAction(overrides: Record<string, unknown> = {}) {
    return {
        type: 'arpeggiate' as const,
        payload: {
            clipId: 'c1',
            expectedTrackId: 't1',
            trackName: 'Keys',
            expectedTrackFrozen: false,
            clipName: 'Chord',
            expectedClipLocked: false,
            expectedNotes: structuredClone(SOURCE_NOTES),
            addedNotes: structuredClone(ADDED_NOTES),
            ...overrides,
        },
    };
}

describe('projectArpeggiateNotes', () => {
    it('projects a valid guarded arpeggiate action by appending cloned added notes', () => {
        const notesByClipId: Record<string, MidiNote[]> = { c1: structuredClone(SOURCE_NOTES) };
        const action = guardedAction();

        projectArpeggiateNotes(action, notesByClipId);

        expect(notesByClipId.c1).toEqual([...SOURCE_NOTES, ...ADDED_NOTES]);
        expect(notesByClipId.c1?.[2]).not.toBe(action.payload.addedNotes[0]);
    });

    it('leaves notes unchanged when expectedNotes diverges from the projected bucket', () => {
        const peerNotes: MidiNote[] = [{ id: 'peer', pitch: 67, startBeat: 0, duration: 1, velocity: 80, channel: 0 }];
        const notesByClipId: Record<string, MidiNote[]> = { c1: structuredClone(peerNotes) };

        projectArpeggiateNotes(guardedAction(), notesByClipId);

        expect(notesByClipId.c1).toEqual(peerNotes);
    });

    it.each([
        'expectedTrackId',
        'trackName',
        'expectedTrackFrozen',
        'clipName',
        'expectedClipLocked',
        'expectedNotes',
        'addedNotes',
    ] as const)('leaves notes unchanged when guard field %s is missing', (field) => {
        const notesByClipId: Record<string, MidiNote[]> = { c1: structuredClone(SOURCE_NOTES) };
        const action = guardedAction();
        delete action.payload[field];

        projectArpeggiateNotes(action, notesByClipId);

        expect(notesByClipId.c1).toEqual(SOURCE_NOTES);
    });
});
