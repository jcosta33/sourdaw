import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Clip, defaultTrackState, type Track, trackStore } from '#/modules/Arrangement/stores';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { addMidiNote, moveMidiCC, movePitchBend } from '#/modules/MIDI/useCases';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { beatToPianoRollX } from '../../../helpers/audibleNoteWindow';
import { readClipBeatAtSongBeat } from '../../../helpers/clipPlayheadBeat';
import { getVisiblePitches } from '../../../helpers/pianoRollConstants';
import { cellStartAtPointer } from '../../../hooks/pianoRollInteractions/interactionModel';
import { drawSilentRegions } from '../overlayRenderer';
import { hitTestPianoRollNotes, selectNotesInLasso, selectNotesInRubberBand } from '../pianoRollGeometry';
import { drawBeatRuler } from '../rulerRenderer';

function createCanvasStub(): CanvasRenderingContext2D {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new TypeError('expected the 2d canvas stub');
    }
    return ctx;
}

function makeClip(overrides: Partial<Clip> & Pick<Clip, 'id' | 'startBeat' | 'endBeat'>): Clip {
    return {
        trackId: 'track-1',
        name: overrides.id,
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

describe('trimmed-loop piano roll viewport alignment', () => {
    beforeEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        midiStore.set(structuredClone(defaultMidiStoreState));
    });

    afterEach(() => {
        trackStore.set(structuredClone(defaultTrackState));
        midiStore.set(structuredClone(defaultMidiStoreState));
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it('labels bar 0 at x=0 and bar 1 at x=160 (and beat 0.2 at x=48 when beatWidth=48)', () => {
        const ctx = createCanvasStub();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 0, widthPx: 240, beatWidth: 40, dpr: 1, originBeat: -4 });

        expect(fillText).toHaveBeenCalledWith('0', 4, 13);
        expect(fillText).toHaveBeenCalledWith('1', 164, 13);

        fillText.mockClear();
        drawBeatRuler({ ctx, startPx: 0, widthPx: 240, beatWidth: 48, dpr: 1, originBeat: -4 });

        expect(fillText).toHaveBeenCalledWith('0', 4, 13);
        expect(fillText).toHaveBeenCalledWith('0.2', 52, 13);
        expect(fillText).toHaveBeenCalledWith('1', 196, 13);
    });

    it('leaves [0, 160) clear in drawSilentRegions and dims [160, view.rightPx] with an edge line at x=160', () => {
        const ctx = createCanvasStub();
        const fillRect = vi.spyOn(ctx, 'fillRect');

        drawSilentRegions({
            ctx,
            window: { startBeat: -4, endBeat: 0, windowLengthBeats: 4 },
            beatWidth: 40,
            view: { leftPx: 0, rightPx: 400 },
            noteAreaHeight: 100,
            originBeat: -4,
        });

        const calls = fillRect.mock.calls;
        const veils = calls.filter(([, , width]) => width > 1);
        const edgeLines = calls.filter(([, , width]) => width === 1);
        expect(veils).toEqual([[160, 0, 240, 100]]);
        expect(edgeLines).toEqual([[160, 0, 1, 100]]);
    });

    it('aligns note hit-testing, rubber-band, and lasso selection at x=20..60 for a note at startBeat=-3.5', () => {
        const notes = [{ id: 'n1', pitch: 60, startBeat: -3.5, duration: 1, velocity: 100 }];
        const visiblePitches = getVisiblePitches('chromatic', 0, false);

        expect(
            hitTestPianoRollNotes({
                x: 40,
                y: 1080,
                beatWidth: 40,
                rowHeight: 16,
                scaleType: 'chromatic',
                scaleRoot: 0,
                isFolded: false,
                notes,
                clipId: 'clip-1',
                originBeat: -4,
            })?.edge
        ).toBe('body');
        expect(
            hitTestPianoRollNotes({
                x: 180,
                y: 1080,
                beatWidth: 40,
                rowHeight: 16,
                scaleType: 'chromatic',
                scaleRoot: 0,
                isFolded: false,
                notes,
                clipId: 'clip-1',
                originBeat: -4,
            })
        ).toBeNull();

        expect(
            selectNotesInRubberBand({
                rect: { x: 20, y: 1072, w: 40, h: 16 },
                beatWidth: 40,
                rowHeight: 16,
                visiblePitches,
                notes,
                clipId: 'clip-1',
                originBeat: -4,
            })
        ).toEqual(new Set(['n1']));
        expect(
            selectNotesInRubberBand({
                rect: { x: 180, y: 1072, w: 40, h: 16 },
                beatWidth: 40,
                rowHeight: 16,
                visiblePitches,
                notes,
                clipId: 'clip-1',
                originBeat: -4,
            })
        ).toEqual(new Set());

        expect(
            selectNotesInLasso({
                path: [
                    { x: 15, y: 1070 },
                    { x: 65, y: 1070 },
                    { x: 65, y: 1090 },
                    { x: 15, y: 1090 },
                ],
                beatWidth: 40,
                rowHeight: 16,
                visiblePitches,
                notes,
                clipId: 'clip-1',
                originBeat: -4,
            })
        ).toEqual(new Set(['n1']));
        expect(
            selectNotesInLasso({
                path: [
                    { x: 175, y: 1070 },
                    { x: 225, y: 1070 },
                    { x: 225, y: 1090 },
                    { x: 175, y: 1090 },
                ],
                beatWidth: 40,
                rowHeight: 16,
                visiblePitches,
                notes,
                clipId: 'clip-1',
                originBeat: -4,
            })
        ).toEqual(new Set());
    });

    it('snaps negative pointer beats left and normalizes -0 to +0 in cellStartAtPointer', () => {
        expect(cellStartAtPointer(0.25, -3.4)).toBe(-3.5);
        expect(Object.is(cellStartAtPointer(0.25, -0), true)).toBe(true);
    });

    it('maps song beat 4.5 to x=20 via readClipBeatAtSongBeat and beatToPianoRollX', () => {
        const trimmedClip = makeClip({
            id: 'clip-1',
            startBeat: 4,
            endBeat: 12,
            loopEnabled: true,
            loopOriginBeat: 0,
            loopLength: 4,
            midiOffsetBeats: 0,
        });
        trackStore.set({ tracks: [makeTrack([trimmedClip])], selectedTrackId: 'track-1', ghostClips: [] });

        const clipBeat = readClipBeatAtSongBeat('clip-1', 4.5);
        expect(clipBeat).toBe(-3.5);
        expect(beatToPianoRollX(clipBeat!, 40, -4)).toBe(20);
    });

    it('clamps addMidiNote, moveMidiCC, and movePitchBend to -4 on trimmed clips and 0 on untrimmed clips', () => {
        const trimmedClip = makeClip({
            id: 'clip-1',
            startBeat: 4,
            endBeat: 12,
            loopEnabled: true,
            loopOriginBeat: 0,
            loopLength: 4,
            midiOffsetBeats: 0,
        });
        const untrimmedClip = makeClip({
            id: 'clip-2',
            startBeat: 0,
            endBeat: 8,
            loopEnabled: false,
        });
        trackStore.set({ tracks: [makeTrack([trimmedClip, untrimmedClip])], selectedTrackId: 'track-1', ghostClips: [] });
        midiStore.set({
            ...defaultMidiStoreState,
            ccByClipId: {
                'clip-1': [{ id: 'cc-1', controller: 1, value: 64, beat: -2, channel: 0 }],
                'clip-2': [{ id: 'cc-2', controller: 1, value: 64, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {
                'clip-1': [{ id: 'pb-1', value: 0, beat: -2, channel: 0 }],
                'clip-2': [{ id: 'pb-2', value: 0, beat: 1, channel: 0 }],
            },
        });

        expect(addMidiNote('clip-1', 60, -3.5, 1).startBeat).toBe(-3.5);
        expect(addMidiNote('clip-1', 60, -6, 1).startBeat).toBe(-4);
        expect(addMidiNote('clip-2', 60, -1, 1).startBeat).toBe(0);

        moveMidiCC('clip-1', 'cc-1', -3.5, 64);
        expect(midiStore.value?.ccByClipId['clip-1']?.[0]?.beat).toBe(-3.5);
        moveMidiCC('clip-1', 'cc-1', -6, 64);
        expect(midiStore.value?.ccByClipId['clip-1']?.[0]?.beat).toBe(-4);
        moveMidiCC('clip-2', 'cc-2', -1, 64);
        expect(midiStore.value?.ccByClipId['clip-2']?.[0]?.beat).toBe(0);

        movePitchBend('clip-1', 'pb-1', -3.5, 1000);
        expect(midiStore.value?.pitchBendByClipId['clip-1']?.[0]?.beat).toBe(-3.5);
        movePitchBend('clip-1', 'pb-1', -6, 1000);
        expect(midiStore.value?.pitchBendByClipId['clip-1']?.[0]?.beat).toBe(-4);
        movePitchBend('clip-2', 'pb-2', -1, 1000);
        expect(midiStore.value?.pitchBendByClipId['clip-2']?.[0]?.beat).toBe(0);
    });
});
