import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    type Clip,
    defaultTrackState,
    type Track,
    trackStore,
    type TrackStoreState,
} from '#/modules/Arrangement/stores';
import { projectMidiClipPlayback } from '#/modules/MIDI/useCases';

import { readClipBeatAtSongBeat, readClipPlayheadBeat } from '../clipPlayheadBeat';

type MidiNote = Parameters<typeof projectMidiClipPlayback>[0]['notes'][number];

const transportMocks = vi.hoisted(() => ({
    captureGestureBeat: vi.fn<() => number>(() => 0),
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    captureGestureBeat: transportMocks.captureGestureBeat,
}));

const CLIP_ID = 'clip-1';

type ClipOverrides = Partial<Clip> & Pick<Clip, 'startBeat' | 'endBeat'>;

function makeClip(overrides: ClipOverrides): Clip {
    return {
        id: CLIP_ID,
        trackId: 'track-1',
        name: 'Clip 1',
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00aaff',
        locked: false,
        muted: false,
        ...overrides,
    };
}

function makeTrack(clips: Clip[]): Track {
    return {
        id: 'track-1',
        name: 'Track 1',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#00aaff',
        clips,
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function seedClip(overrides: ClipOverrides): Clip {
    const clip = makeClip(overrides);
    trackStore.set({
        ...defaultTrackState,
        tracks: [makeTrack([clip])],
    });
    return clip;
}

function makeNote(startBeat: number): MidiNote {
    return {
        id: 'note-1',
        pitch: 60,
        startBeat,
        duration: 0.25,
        velocity: 100,
    };
}

function assertRoundTripPlayback(clip: Clip, playheadBeat: number, clipBeat: number): void {
    const projected = projectMidiClipPlayback({
        notes: [makeNote(clipBeat)],
        controlChanges: [],
        clip: {
            id: clip.id,
            startBeat: clip.startBeat,
            endBeat: clip.endBeat,
            midiOffsetBeats: clip.midiOffsetBeats,
            loopEnabled: clip.loopEnabled,
            loopLength: clip.loopLength,
            loopOriginBeat: clip.loopOriginBeat,
        },
    });
    const matching = projected.notes.filter(
        (note) => note.beatsIntoNote === undefined && Math.abs(note.startBeat - playheadBeat) < 1e-10
    );
    expect(matching).toHaveLength(1);
    expect(matching[0]?.startBeat).toBeCloseTo(playheadBeat, 10);
    expect(matching[0]?.beatsIntoNote).toBeUndefined();
    expect(readClipBeatAtSongBeat(clip.id, playheadBeat)).toBe(clipBeat);
}

describe('readClipBeatAtSongBeat', () => {
    let originalTrackState: TrackStoreState | null;

    beforeEach(() => {
        originalTrackState = trackStore.value;
        seedClip({ startBeat: 1, endBeat: 12 });
    });

    afterEach(() => {
        trackStore.set(originalTrackState ?? defaultTrackState);
    });

    it.each([
        { label: 'a clip that is not in the arrangement', clipId: 'missing-clip', songBeat: 4 },
        { label: 'a song beat before the clip', clipId: CLIP_ID, songBeat: 0.5 },
        { label: "a song beat on the clip's end", clipId: CLIP_ID, songBeat: 12 },
    ])('has no clip beat for $label', ({ clipId, songBeat }) => {
        expect(readClipBeatAtSongBeat(clipId, songBeat)).toBeUndefined();
    });
});

describe('readClipPlayheadBeat', () => {
    let originalTrackState: TrackStoreState | null;

    beforeEach(() => {
        originalTrackState = trackStore.value;
        transportMocks.captureGestureBeat.mockReset();
        transportMocks.captureGestureBeat.mockReturnValue(0);
    });

    afterEach(() => {
        trackStore.set(originalTrackState ?? defaultTrackState);
        vi.restoreAllMocks();
    });

    it('returns undefined for a missing clip id', () => {
        seedClip({ startBeat: 1, endBeat: 12, loopEnabled: true, loopLength: 4 });
        transportMocks.captureGestureBeat.mockReturnValue(4.5);
        expect(readClipPlayheadBeat('missing-clip')).toBeUndefined();
    });

    it.each([0.99, 12.0])('partial trim on anchored looped clip: outside span %s -> undefined', (playheadBeat) => {
        seedClip({
            startBeat: 1,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 1,
            loopOriginBeat: 0,
        });
        transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
        expect(readClipPlayheadBeat(CLIP_ID)).toBeUndefined();
    });

    it.each([
        { playheadBeat: 1.0, expected: 1.0 },
        { playheadBeat: 3.9, expected: 3.9 },
        { playheadBeat: 4.0, expected: 0.0 },
        { playheadBeat: 4.5, expected: 0.5 },
        { playheadBeat: 8.5, expected: 0.5 },
    ])('partial trim on anchored looped clip: playhead $playheadBeat -> $expected', ({ playheadBeat, expected }) => {
        const clip = seedClip({
            startBeat: 1,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 1,
            loopOriginBeat: 0,
        });
        transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
        const actual = readClipPlayheadBeat(CLIP_ID);
        expect(actual).toBeCloseTo(expected, 10);
        assertRoundTripPlayback(clip, playheadBeat, actual!);
    });

    it.each([
        { playheadBeat: 4.5, expected: -3.5 },
        { playheadBeat: 8.5, expected: -3.5 },
    ])('whole-loop trim: playhead $playheadBeat -> $expected', ({ playheadBeat, expected }) => {
        const clip = seedClip({
            startBeat: 4,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 0,
            loopOriginBeat: 0,
        });
        transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
        const actual = readClipPlayheadBeat(CLIP_ID);
        expect(actual).toBeCloseTo(expected, 10);
        assertRoundTripPlayback(clip, playheadBeat, actual!);
    });

    it.each([
        { playheadBeat: 5.0, expected: -3.0 },
        { playheadBeat: 6.0, expected: -2.0 },
        { playheadBeat: 8.5, expected: -3.5 },
    ])('whole-loop + partial trim: playhead $playheadBeat -> $expected', ({ playheadBeat, expected }) => {
        const clip = seedClip({
            startBeat: 5,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 1,
            loopOriginBeat: 0,
        });
        transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
        const actual = readClipPlayheadBeat(CLIP_ID);
        expect(actual).toBeCloseTo(expected, 10);
        assertRoundTripPlayback(clip, playheadBeat, actual!);
    });

    it.each([
        { playheadBeat: 3.0, expected: 4.0 },
        { playheadBeat: 4.0, expected: 1.0 },
        { playheadBeat: 4.5, expected: 1.5 },
    ])(
        'leftward trim past anchor (negative advance): playhead $playheadBeat -> $expected',
        ({ playheadBeat, expected }) => {
            const clip = seedClip({
                startBeat: 3,
                endBeat: 12,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 0,
                loopOriginBeat: 4,
            });
            transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
            const actual = readClipPlayheadBeat(CLIP_ID);
            expect(actual).toBeCloseTo(expected, 10);
            assertRoundTripPlayback(clip, playheadBeat, actual!);
        }
    );

    it.each([
        { midiOffsetBeats: 0, playheadBeat: 5.5, expected: 0.5 },
        { midiOffsetBeats: 1, playheadBeat: 5.5, expected: 1.5 },
    ])(
        'unanchored looped clip (midiOffsetBeats=$midiOffsetBeats): playhead $playheadBeat -> $expected',
        ({ midiOffsetBeats, playheadBeat, expected }) => {
            const clip = seedClip({
                startBeat: 1,
                endBeat: 12,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats,
            });
            transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
            const actual = readClipPlayheadBeat(CLIP_ID);
            expect(actual).toBeCloseTo(expected, 10);
            assertRoundTripPlayback(clip, playheadBeat, actual!);
        }
    );

    it('unlooped clip ignores a stale loopOriginBeat', () => {
        const clip = seedClip({
            startBeat: 1,
            endBeat: 12,
            loopEnabled: false,
            loopLength: 4,
            midiOffsetBeats: 1,
            loopOriginBeat: 0,
        });
        transportMocks.captureGestureBeat.mockReturnValue(6.5);
        const actual = readClipPlayheadBeat(CLIP_ID);
        expect(actual).toBeCloseTo(6.5, 10);
        assertRoundTripPlayback(clip, 6.5, actual!);
    });

    it.each([
        { playheadBeat: 4.5, expected: 4.5 },
        { playheadBeat: 11.5, expected: 0.5 },
    ])(
        'duration-derived looped clip (no loopLength): playhead $playheadBeat -> $expected',
        ({ playheadBeat, expected }) => {
            const clip = seedClip({
                startBeat: 1,
                endBeat: 12,
                loopEnabled: true,
                midiOffsetBeats: 1,
                loopOriginBeat: 0,
            });
            transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
            const actual = readClipPlayheadBeat(CLIP_ID);
            expect(actual).toBeCloseTo(expected, 10);
            assertRoundTripPlayback(clip, playheadBeat, actual!);
        }
    );

    it.each([
        { playheadBeat: 0.95, expected: -0.55 },
        { playheadBeat: 1.2, expected: -0.6 },
    ])(
        'decimal float-noise whole-loop trim snaps on seam: playhead $playheadBeat -> $expected',
        ({ playheadBeat, expected }) => {
            const clip = seedClip({
                startBeat: 0.9,
                endBeat: 2.1,
                loopEnabled: true,
                loopLength: 0.3,
                midiOffsetBeats: 0,
                loopOriginBeat: 0.3,
            });
            transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
            const actual = readClipPlayheadBeat(CLIP_ID);
            expect(actual).toBeCloseTo(expected, 10);
            assertRoundTripPlayback(clip, playheadBeat, actual!);
        }
    );

    it.each([Number.POSITIVE_INFINITY, Number.NaN])(
        'non-finite loopOriginBeat (%s) degrades to unanchored behavior',
        (loopOriginBeat) => {
            const clip = seedClip({
                startBeat: 1,
                endBeat: 12,
                loopEnabled: true,
                loopLength: 4,
                midiOffsetBeats: 1,
                loopOriginBeat,
            });
            transportMocks.captureGestureBeat.mockReturnValue(5.5);
            const actual = readClipPlayheadBeat(CLIP_ID);
            expect(actual).toBeCloseTo(1.5, 10);
            assertRoundTripPlayback(clip, 5.5, actual!);
        }
    );

    it.each([
        { label: 'positive sub-tolerance advance at head', advanceBeats: 1e-10, playheadBeat: 1.0 },
        { label: 'positive sub-tolerance advance mid-pass', advanceBeats: 1e-10, playheadBeat: 4.5 },
        { label: 'positive sub-tolerance advance wrapped sliver', advanceBeats: 1e-10, playheadBeat: 4.99999999995 },
        { label: 'negative sub-tolerance advance mid-pass', advanceBeats: -1e-10, playheadBeat: 4.5 },
    ])('$label matches playback exactly', ({ advanceBeats, playheadBeat }) => {
        const clip = seedClip({
            startBeat: 1,
            endBeat: 12,
            loopEnabled: true,
            loopLength: 4,
            midiOffsetBeats: 0,
            loopOriginBeat: 1 - advanceBeats,
        });
        transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
        const actual = readClipPlayheadBeat(CLIP_ID);
        expect(actual).toBeDefined();
        assertRoundTripPlayback(clip, playheadBeat, actual!);
    });

    it.each([
        { label: 'NaN playhead (looped)', loopEnabled: true, endBeat: 12, playheadBeat: Number.NaN },
        { label: 'NaN playhead (unlooped)', loopEnabled: false, endBeat: 12, playheadBeat: Number.NaN },
        { label: 'Infinity end (looped)', loopEnabled: true, endBeat: Number.POSITIVE_INFINITY, playheadBeat: 4.5 },
        { label: 'Infinity end (unlooped)', loopEnabled: false, endBeat: Number.POSITIVE_INFINITY, playheadBeat: 4.5 },
        { label: 'NaN end (looped)', loopEnabled: true, endBeat: Number.NaN, playheadBeat: 4.5 },
        { label: 'NaN end (unlooped)', loopEnabled: false, endBeat: Number.NaN, playheadBeat: 4.5 },
    ])('returns undefined for $label', ({ loopEnabled, endBeat, playheadBeat }) => {
        seedClip({
            startBeat: 1,
            endBeat,
            loopEnabled,
            loopLength: 4,
            midiOffsetBeats: 0,
            loopOriginBeat: 0,
        });
        transportMocks.captureGestureBeat.mockReturnValue(playheadBeat);
        expect(readClipPlayheadBeat(CLIP_ID)).toBeUndefined();
    });

    it.each([0, -4, Number.NaN])(
        'degenerate configured loopLength (%s) falls back to clip duration and round-trips',
        (loopLength) => {
            const clip = seedClip({
                startBeat: 1,
                endBeat: 12,
                loopEnabled: true,
                loopLength,
                midiOffsetBeats: 1,
                loopOriginBeat: 0,
            });
            transportMocks.captureGestureBeat.mockReturnValue(11.5);
            const actual = readClipPlayheadBeat(CLIP_ID);
            expect(actual).toBeCloseTo(0.5, 10);
            assertRoundTripPlayback(clip, 11.5, actual!);
        }
    );
});
