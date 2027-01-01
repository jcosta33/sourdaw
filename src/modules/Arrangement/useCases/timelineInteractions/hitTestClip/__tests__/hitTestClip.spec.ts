import { describe, it, expect, vi, beforeEach } from 'vitest';

import { hitTestClip } from '../hitTestClip';

import type { TimelineRenderModel, TrackRenderModel } from '../../../../models/TimelineRenderModel';
import type { getTrackAtY as originalGetTrackAtY } from '../../getTrackAtY';

type ViewState = { pixelsPerBeat: number; scrollX: number; scrollY: number };

const mocks = vi.hoisted(() => {
    const timelineViewStore: { value: ViewState | null } = {
        value: { pixelsPerBeat: 50, scrollX: 0, scrollY: 0 },
    };
    return {
        timelineViewStore,
        buildTimelineRenderModel: vi.fn<() => TimelineRenderModel | null>(),
        getTrackAtY: vi.fn<typeof originalGetTrackAtY>(),
    };
});

vi.mock('../../../../stores/timelineViewStore', () => ({
    timelineViewStore: mocks.timelineViewStore,
}));

vi.mock('../../../buildTimelineRenderModel', () => ({
    buildTimelineRenderModel: mocks.buildTimelineRenderModel,
}));

vi.mock('../../getTrackAtY', () => ({
    getTrackAtY: mocks.getTrackAtY,
}));

function makeRenderModel(tracks: TrackRenderModel[]): TimelineRenderModel {
    return {
        dataDirty: false,
        tracks,
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        playheadPosition: 0,
        viewportStartBeat: 0,
        viewportEndBeat: 32,
        beatsPerPixel: 1 / 50,
        pixelsPerBeat: 50,
        trackHeight: 80,
        scrollY: 0,
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
    };
}

function makeMidiTrack(): TrackRenderModel {
    return {
        id: 'track-1',
        name: 'Track 1',
        index: 0,
        kind: 'midi',
        color: '#000',
        muted: false,
        soloed: false,
        height: 80,
        clips: [
            {
                id: 'clip-1',
                startBeat: 0,
                endBeat: 4,
                name: 'Clip 1',
                color: '#000',
                type: 'midi',
                muted: false,
                isInlineEditing: false,
                midiNotes: [],
                fadeInBeats: 0,
                fadeOutBeats: 0,
            },
        ],
        variationLanes: [],
        automationMode: 'read',
    };
}

describe('hitTestClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.timelineViewStore.value = { pixelsPerBeat: 50, scrollX: 0, scrollY: 0 };
    });

    it('returns null when no render model', () => {
        mocks.buildTimelineRenderModel.mockReturnValue(null);
        expect(hitTestClip(100, 100)).toBeNull();
    });

    it('returns null when no tracks at coordinate', () => {
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([]));
        expect(hitTestClip(100, 100)).toBeNull();
    });

    it('returns the clip under the cursor when the click lands inside its beat range', () => {
        mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([makeMidiTrack()]));

        // pixelsPerBeat 50, clip spans beat 0..4 => pixels 0..200. X=100 => beat 2 (inside).
        const result = hitTestClip(100, 40);

        expect(result).toEqual({ clipId: 'clip-1', trackId: 'track-1' });
    });

    it('returns null when coordinate is outside clip bounds', () => {
        mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([makeMidiTrack()]));

        const result = hitTestClip(500, 40);
        expect(result).toBeNull();
    });

    it('returns null when getTrackAtY finds no track', () => {
        mocks.getTrackAtY.mockReturnValue(null);
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([]));
        expect(hitTestClip(100, 100)).toBeNull();
    });

    it('returns null when the resolved track index is out of range', () => {
        mocks.getTrackAtY.mockReturnValue({ index: 5, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([makeMidiTrack()]));

        expect(hitTestClip(100, 40)).toBeNull();
    });

    it('returns null when the view state has not loaded', () => {
        mocks.timelineViewStore.value = null;
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([makeMidiTrack()]));

        expect(hitTestClip(100, 40)).toBeNull();
    });

    it('hit-tests individual notes while inline-editing a midi clip', () => {
        const note = { id: 'note-1', startBeat: 1, duration: 1, pitch: 60, velocity: 100 };
        const track = makeMidiTrack();
        track.clips[0]!.isInlineEditing = true;
        track.clips[0]!.midiNotes = [note];
        mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

        // Note occupies beat 1..2 => pixel X 50..100; pitch 60 is the bottom row of
        // the 60..71 window, contentY ~72..77 under an 80px track. Click X=75, Y=75.
        const result = hitTestClip(75, 75);

        expect(result).toMatchObject({ clipId: 'clip-1', trackId: 'track-1', noteId: 'note-1', pitch: 60 });
    });

    it('falls back to the whole clip when the inline-edit click misses every note', () => {
        const note = { id: 'note-1', startBeat: 1, duration: 1, pitch: 60, velocity: 100 };
        const track = makeMidiTrack();
        track.clips[0]!.isInlineEditing = true;
        track.clips[0]!.midiNotes = [note];
        mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

        // Click inside the clip beat range but far from any note row.
        const result = hitTestClip(75, 1);

        expect(result).toEqual({ clipId: 'clip-1', trackId: 'track-1' });
    });

    describe('inline MIDI clip away from beat 0', () => {
        const inlineClipAt = (overrides: Partial<TrackRenderModel['clips'][number]>): TrackRenderModel => {
            const track = makeMidiTrack();
            track.clips[0] = {
                ...track.clips[0]!,
                startBeat: 8,
                endBeat: 12,
                isInlineEditing: true,
                ...overrides,
            };
            return track;
        };

        // Notes are clip-relative, so this one is drawn 1 beat into a clip that starts at beat 8.
        const note = { id: 'note-1', startBeat: 1, duration: 1, pitch: 60, velocity: 100 };
        // Pitch 60 is the bottom row of the 60..71 window: contentY 71.7..78 in an 80px track.
        const NOTE_ROW_Y = 75;

        it('hits a note where it is drawn, not at its absolute beat position', () => {
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([inlineClipAt({ midiNotes: [note] })]));

            // Drawn at beat 9..10 => X 450..500.
            expect(hitTestClip(475, NOTE_ROW_Y)).toMatchObject({ clipId: 'clip-1', noteId: 'note-1', pitch: 60 });
            // Beat 1..2 (X 50..100) is where an absolute reading would put it; no clip is there.
            expect(hitTestClip(75, NOTE_ROW_Y)).toBeNull();
        });

        it('hits a note at the clip start when the clip plays from an offset', () => {
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(
                makeRenderModel([inlineClipAt({ midiNotes: [note], midiOffsetBeats: 1 })])
            );

            // The offset pulls the note to the clip start: beat 8..9 => X 400..450.
            expect(hitTestClip(425, NOTE_ROW_Y)).toMatchObject({ noteId: 'note-1' });
            expect(hitTestClip(475, NOTE_ROW_Y)).not.toHaveProperty('noteId');
        });

        it('hits a note in a loop repeat', () => {
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(
                makeRenderModel([inlineClipAt({ endBeat: 16, midiNotes: [note], loopEnabled: true, loopLength: 4 })])
            );

            // Repeats at beat 9..10 and 13..14 => the second sits at X 650..700.
            expect(hitTestClip(675, NOTE_ROW_Y)).toMatchObject({ clipId: 'clip-1', noteId: 'note-1', pitch: 60 });
        });

        it('returns the pitch row and source beat under the pointer in empty space', () => {
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(
                makeRenderModel([inlineClipAt({ midiNotes: [], midiOffsetBeats: 1 })])
            );

            // X 500 is 2 beats into the clip, arrangement beat 10; the empty window is 71..60, so row 3 (y 21..27.5) is pitch 68.
            expect(hitTestClip(500, 24)).toEqual({
                clipId: 'clip-1',
                trackId: 'track-1',
                pointerBeat: 10,
                pitch: 68,
            });
        });

        it('returns no position for a non-inline clip', () => {
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(
                makeRenderModel([inlineClipAt({ isInlineEditing: false, midiNotes: [note] })])
            );

            expect(hitTestClip(500, 24)).toEqual({ clipId: 'clip-1', trackId: 'track-1' });
        });
    });

    it('hit-tests clips inside variation lanes below the main track body', () => {
        const track = makeMidiTrack();
        // Move the main clip out of the way so the beat-range match doesn't win first.
        track.clips[0] = { ...track.clips[0]!, startBeat: 8, endBeat: 12 };
        track.height = 80;
        track.variationLanes = [
            {
                id: 'lane-1',
                name: 'Lane 1',
                clips: [
                    {
                        id: 'var-clip-1',
                        startBeat: 0,
                        endBeat: 4,
                        name: 'Var',
                        color: '#000',
                        type: 'midi',
                        muted: false,
                        isInlineEditing: false,
                        midiNotes: [],
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                ],
            },
        ];
        mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

        // Variation lane sits at trackYOffset(0) + trackHeight(80) + 0*24 = 80..104.
        // contentY = canvasY + scrollY(0). Click Y=90 (in lane), X=100 (beat 2).
        const result = hitTestClip(100, 90);

        expect(result).toEqual({ clipId: 'var-clip-1', trackId: 'track-1' });
    });

    it('returns null for a variation-lane click that lands in an empty lane gap', () => {
        const track = makeMidiTrack();
        track.height = 80;
        track.variationLanes = [
            {
                id: 'lane-1',
                name: 'Lane 1',
                clips: [
                    {
                        id: 'var-clip-1',
                        startBeat: 0,
                        endBeat: 4,
                        name: 'Var',
                        color: '#000',
                        type: 'midi',
                        muted: false,
                        isInlineEditing: false,
                        midiNotes: [],
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                    },
                ],
            },
        ];
        mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
        mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

        // In the lane row (Y=90) but past the clip's beat range (X=500 => beat 10).
        expect(hitTestClip(500, 90)).toBeNull();
    });

    describe('overlapping clips', () => {
        function makeClip(
            id: string,
            startBeat: number,
            endBeat: number,
            overrides: Partial<TrackRenderModel['clips'][number]> = {}
        ): TrackRenderModel['clips'][number] {
            return {
                id,
                startBeat,
                endBeat,
                name: id,
                color: '#000',
                type: 'midi',
                muted: false,
                isInlineEditing: false,
                midiNotes: [],
                fadeInBeats: 0,
                fadeOutBeats: 0,
                ...overrides,
            };
        }

        it('hits the later (top) clip inside a main-track overlap and the covered clip outside it', () => {
            const track = makeMidiTrack();
            track.clips = [makeClip('c1', 0, 8), makeClip('c2', 4, 12)];
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

            // Overlap spans beat 4..8 (X 200..400). X=300 => beat 6.
            expect(hitTestClip(300, 40)).toEqual({ clipId: 'c2', trackId: 'track-1' });
            // Uncovered left part of c1 spans beat 0..4 (X 0..200). X=100 => beat 2.
            expect(hitTestClip(100, 40)).toEqual({ clipId: 'c1', trackId: 'track-1' });
        });

        it('hits the non-inline top clip instead of inline-edit notes on the covered clip', () => {
            const track = makeMidiTrack();
            const coveredNote = { id: 'covered-note', startBeat: 5, duration: 1, pitch: 60, velocity: 100 };
            track.clips = [
                makeClip('c1', 0, 8, { isInlineEditing: true, midiNotes: [coveredNote] }),
                makeClip('c2', 4, 12, { isInlineEditing: false }),
            ];
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

            // Covered note is at beat 5..6 (X 250..300), pitch 60 (row Y ~72..78).
            expect(hitTestClip(275, 75)).toEqual({ clipId: 'c2', trackId: 'track-1' });
        });

        it('hits an inline-edit note on the top clip inside an overlap', () => {
            const track = makeMidiTrack();
            const topNote = { id: 'top-note', startBeat: 1, duration: 1, pitch: 60, velocity: 100 };
            track.clips = [
                makeClip('c1', 0, 8),
                makeClip('c2', 4, 12, { isInlineEditing: true, midiNotes: [topNote] }),
            ];
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

            // Top note is clip-relative beat 1..2 inside c2 starting at 4 => arrangement beat 5..6 (X 250..300).
            expect(hitTestClip(275, 75)).toMatchObject({
                clipId: 'c2',
                trackId: 'track-1',
                noteId: 'top-note',
                pitch: 60,
            });
        });

        it('hits the later (top) clip inside a variation-lane overlap', () => {
            const track = makeMidiTrack();
            track.clips = [];
            track.height = 80;
            track.variationLanes = [
                {
                    id: 'lane-1',
                    name: 'Lane 1',
                    clips: [makeClip('var-1', 0, 8), makeClip('var-2', 4, 12)],
                },
            ];
            mocks.getTrackAtY.mockReturnValue({ index: 0, id: 'track-1' });
            mocks.buildTimelineRenderModel.mockReturnValue(makeRenderModel([track]));

            // Lane row is Y 80..104; overlap spans beat 4..8 (X 200..400). X=300 => beat 6.
            expect(hitTestClip(300, 90)).toEqual({ clipId: 'var-2', trackId: 'track-1' });
        });
    });
});
