import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { type ProjectContext, type ProjectContextTrack } from '../../models/ProjectContext';
import { formatEmptyBatchNotice } from '../formatEmptyBatchNotice';
import { readUnplannedChordMentionNotice, UNPLANNED_CHORD_MENTION_NOTICE } from '../readUnplannedChordMentionNotice';

function makeContext(overrides: Partial<ProjectContext> = {}): ProjectContext {
    return {
        tempo: 120,
        timeSignature: [4, 4],
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 16,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 0,
        metronomeEnabled: false,
        metronomeVolume: 0.5,
        masterGain: 1,
        tracks: [],
        markers: [],
        sections: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        activeView: 'arrange',
        playheadPosition: 0,
        ...overrides,
    };
}

function makeTrack(overrides: Partial<ProjectContextTrack> = {}): ProjectContextTrack {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        clipCount: 0,
        deviceCount: 0,
        clips: [],
        devices: [],
        ...overrides,
    };
}

const editGuard = {
    trackId: 'track-1',
    expectedNotes: [],
    expectedNotesBucketPresent: true,
    editWindow: { startBeat: 0, endBeat: 16 },
    scope: {
        allowedNoteIds: [],
        protectedNoteIds: [],
        protectedWindows: [],
        insertionWindows: [{ startBeat: 0, endBeat: 16 }],
        insertionBudget: 8,
    },
};

const muteTrackAction: AppAction = {
    type: 'muteTrack',
    payload: { trackId: 'track-drums', muted: true, expectedMuted: false },
};
const setTempoAction: AppAction = { type: 'setTempo', payload: { bpm: 100 } };
const addChordAction: AppAction = {
    type: 'addChordEvent',
    payload: { beat: 4, root: 7, quality: '7', duration: 4 },
};
const addNotesAction: AppAction = {
    type: 'addNotes',
    payload: {
        clipId: 'clip-1',
        notes: [
            { pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            { pitch: 67, startBeat: 1, duration: 1, velocity: 100 },
        ],
    },
};
const editInsertNoteAction: AppAction = {
    type: 'editMidiNotes',
    payload: {
        clipId: 'clip-1',
        operations: [{ type: 'insert', note: { pitch: 67, startBeat: 4, duration: 1, velocity: 100 } }],
        guard: editGuard,
    },
};
const editDeleteNoteAction: AppAction = {
    type: 'editMidiNotes',
    payload: {
        clipId: 'clip-1',
        operations: [{ type: 'delete', noteId: 'note-1' }],
        guard: editGuard,
    },
};

describe('readUnplannedChordMentionNotice', () => {
    it('returns the advisory for a mixed chord-and-mute request when only muteTrack is planned', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Add G chord at beat 4 and mute Drums',
                actions: [muteTrackAction],
                context: makeContext(),
            })
        ).toBe(UNPLANNED_CHORD_MENTION_NOTICE);
    });

    it.each([
        { label: 'G1', prompt: 'Set tempo to 100 with G7 at bar 2', actions: [setTempoAction] },
        { label: 'G2', prompt: 'Add G7 at bar 2 and set tempo to 100', actions: [setTempoAction] },
        { label: 'G4', prompt: 'Add G7 at bar 2', actions: [] },
        {
            label: 'bare root at position',
            prompt: 'Set tempo to 100 and insert G at beat 8',
            actions: [setTempoAction],
        },
    ])('returns the advisory for $label when no chord or note write is present', ({ prompt, actions }) => {
        expect(
            readUnplannedChordMentionNotice({
                prompt,
                actions,
                context: makeContext(),
            })
        ).toBe(UNPLANNED_CHORD_MENTION_NOTICE);
    });

    it('suppresses the advisory when addChordEvent is present', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Add G7 at bar 2 and set tempo to 100',
                actions: [addChordAction, setTempoAction],
                context: makeContext(),
            })
        ).toBeNull();
    });

    it('suppresses the advisory when addNotes is present', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'add C4 at beat 0 and G4 at beat 1',
                actions: [addNotesAction],
                context: makeContext(),
            })
        ).toBeNull();
    });

    it('suppresses the advisory when editMidiNotes inserts a note', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Add G7 at bar 2',
                actions: [editInsertNoteAction],
                context: makeContext(),
            })
        ).toBeNull();
    });

    it('keeps the advisory when editMidiNotes only deletes without inserting', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Add G7 at bar 2',
                actions: [editDeleteNoteAction],
                context: makeContext(),
            })
        ).toBe(UNPLANNED_CHORD_MENTION_NOTICE);
    });

    it.each(['Mute Drums', 'Set tempo to 100'])('returns null for non-chord prompt "%s"', (prompt) => {
        expect(
            readUnplannedChordMentionNotice({
                prompt,
                actions: [muteTrackAction],
                context: makeContext(),
            })
        ).toBeNull();
    });

    it('returns null when the chord-like token is quoted', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Add a marker named "G7" at bar 2',
                actions: [setTempoAction],
                context: makeContext(),
            })
        ).toBeNull();
    });

    it('returns null when the chord word refers to a project track name', () => {
        const context = makeContext({
            tracks: [makeTrack({ id: 'track-chords', name: 'Chords' })],
        });
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Mute Chords',
                actions: [muteTrackAction],
                context,
            })
        ).toBeNull();
    });

    it('keeps the advisory when addNotes has an empty notes array', () => {
        expect(
            readUnplannedChordMentionNotice({
                prompt: 'Add G7 at bar 2',
                actions: [{ type: 'addNotes', payload: { clipId: 'clip-1', notes: [] } }],
                context: makeContext(),
            })
        ).toBe(UNPLANNED_CHORD_MENTION_NOTICE);
    });

    it('returns a neutral non-refusing advisory for negated chord wording without throwing', () => {
        const notice = readUnplannedChordMentionNotice({
            prompt: 'Mute Lead. Do not delete clips or add a G chord.',
            actions: [muteTrackAction],
            context: makeContext(),
        });
        expect(notice).toBe(UNPLANNED_CHORD_MENTION_NOTICE);
        expect(notice).not.toMatch(/refus|block|denied|error|cannot/iu);
    });
});

describe('formatEmptyBatchNotice', () => {
    it.each([
        { label: 'undefined outcome', outcome: undefined },
        { label: 'no-match outcome', outcome: { kind: 'no-match' as const } },
    ])('appends the advisory for $label when the prompt mentions a chord token', ({ outcome }) => {
        expect(
            formatEmptyBatchNotice({
                baseText: 'No command matched the request.',
                outcome,
                prompt: 'Add G7 at bar 2',
                context: makeContext(),
            })
        ).toBe(`No command matched the request. ${UNPLANNED_CHORD_MENTION_NOTICE}`);
    });

    it.each([
        { label: 'empty answer outcome', outcome: { kind: 'answer' as const, text: '', evidence: [] } },
        {
            label: 'clarify outcome',
            outcome: { kind: 'clarify' as const, reason: 'Which bar?', questions: ['Bar 2?'] },
        },
    ])('leaves $label untouched even when the prompt mentions a chord token', ({ outcome }) => {
        expect(
            formatEmptyBatchNotice({
                baseText: 'Base text.',
                outcome,
                prompt: 'Add G7 at bar 2',
                context: makeContext(),
            })
        ).toBe('Base text.');
    });
});
