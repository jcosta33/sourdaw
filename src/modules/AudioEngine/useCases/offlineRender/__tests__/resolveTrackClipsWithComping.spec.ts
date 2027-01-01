import { describe, it, expect, vi } from 'vitest';

import { type Clip } from '#/modules/Arrangement/stores';

import { resolveTrackClipsWithComping } from '../resolveTrackClipsWithComping';

const mocks = vi.hoisted(() => ({
    takeLaneStoreValue: { value: null as { lanes: unknown[] } | null },
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
    },
}));

function testClip(overrides: Partial<Clip> & Pick<Clip, 'id'>): Clip {
    return {
        trackId: 't1',
        name: 'c',
        startBeat: 0,
        endBeat: 8,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
        ...overrides,
    };
}

describe('resolveTrackClipsWithComping', () => {
    it('carries the selected original MIDI source through the offline comp resolver', () => {
        const midiSource = {
            sourceClipId: 'original',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'original-row', pitch: 60, startBeat: 5.5, duration: 1, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 5,
            sourceEndBeat: 9,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const lane = {
            id: 'lane-midi',
            trackId: 't1',
            takes: [
                {
                    id: 'selected',
                    clipId: 'original',
                    name: 'Selected',
                    startBeat: 0,
                    endBeat: 4,
                    selected: true,
                    sourceOffsetBeats: 5,
                    midiSource,
                },
            ],
            activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected' }],
        };
        const clip = testClip({ id: 'original', type: 'midi', startBeat: 0, endBeat: 8 });

        const resolved = resolveTrackClipsWithComping('t1', [clip], { lanes: [lane] });

        expect(resolved[0]).toMatchObject({ midiTakeId: 'selected', midiTakeSource: midiSource });
        expect(resolved[1]).not.toHaveProperty('midiTakeSource');
    });
    it('carries an unfrozen recorded pass to native and offline MIDI consumers', () => {
        const take = {
            id: 'recorded-pass-2',
            clipId: 'recording',
            name: 'Pass 2',
            startBeat: 8,
            endBeat: 12,
            selected: true,
            sourceOffsetBeats: 4,
            recordingPassIndex: 1,
        };
        const lane = {
            id: 'lane-midi',
            trackId: 't1',
            takes: [take],
            activeCompRegions: [{ startBeat: 8, endBeat: 12, takeId: take.id }],
        };
        const clip = testClip({ id: 'recording', type: 'midi', startBeat: 8, endBeat: 16 });

        const resolved = resolveTrackClipsWithComping('t1', [clip], { lanes: [lane] });

        expect(resolved[0]).toMatchObject({ regionStartBeat: 8, midiTakeRecordingPassIndex: 1 });
        expect(resolved[0]).not.toHaveProperty('midiTakeSource');
        expect(resolved[1]).not.toHaveProperty('midiTakeRecordingPassIndex');
        expect(() =>
            resolveTrackClipsWithComping('t1', [clip], {
                lanes: [{ ...lane, takes: [{ ...take, recordingPassIndex: undefined }] }],
            })
        ).toThrow('Invalid MIDI take recording pass index');
    });

    it('resolves promoted take playback with offset/sourceOffsetBeats when activeCompRegions is empty', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                {
                    id: 'take-rec',
                    clipId: 'rec',
                    name: 'Take Rec',
                    startBeat: 0,
                    endBeat: 4,
                    sourceOffsetBeats: 4,
                    selected: true,
                },
            ],
            activeCompRegions: [],
            baseGapAudioSources: [],
        };
        const clip = testClip({ id: 'rec', startBeat: 0, endBeat: 8, type: 'audio' });

        const resolved = resolveTrackClipsWithComping('t1', [clip], { lanes: [lane] });

        expect(resolved.map((c) => [c.startBeat, c.endBeat, c.sourceStartBeat, c.audioOffsetBeats])).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 4],
        ]);
    });
    it('returns clip bounds as region and source bounds when the lane store is empty', () => {
        mocks.takeLaneStoreValue.value = null;

        const clip = testClip({ id: 'a' });
        const out = resolveTrackClipsWithComping('t1', [clip]);
        expect(out).toHaveLength(1);
        expect(out[0]!.regionStartBeat).toBe(0);
        expect(out[0]!.regionEndBeat).toBe(8);
        expect(out[0]!.sourceStartBeat).toBe(0);
        expect(out[0]!.id).toBe('a');
    });

    it('resolves each loop-recorded take to its own pass, and enters the uncovered tail at the tail’s own beat', () => {
        // Two complete loop passes recorded into ONE continuous clip: every
        // wrap take references the same clipId and the same loop bounds, and
        // only `sourceOffsetBeats` distinguishes which pass's PCM it addresses.
        // Sentinel PCM: pass 1 fills buffer beats [0,4) with A, pass 2 fills
        // [4,8) with B — choosing take-3 must resolve the segment that reads
        // B (four beats into the source), not A. The native live programme and
        // the offline export schedule exactly this resolver's output.
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'rec', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        {
                            id: 'take-2',
                            clipId: 'rec',
                            name: 'Take 2',
                            startBeat: 0,
                            endBeat: 4,
                            selected: false,
                            sourceOffsetBeats: 0,
                        },
                        {
                            id: 'take-3',
                            clipId: 'rec',
                            name: 'Take 3',
                            startBeat: 0,
                            endBeat: 4,
                            selected: false,
                            sourceOffsetBeats: 4,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-3' }],
                },
            ],
        };

        const recording = testClip({ id: 'rec', startBeat: 0, endBeat: 8, audioBufferId: 'rec-buf' });
        const out = resolveTrackClipsWithComping('t1', [recording]);

        // The chosen segment plus the uncovered tail, which still reads the
        // clip origin (pass 1's sentinel A) — but four beats into it, because
        // the tail itself starts four beats after the clip does. Before the
        // displacement fold the tail carried no offset at all and therefore
        // replayed the sentinel from beat 0 while sitting at beat 4.
        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat, clip.audioOffsetBeats])).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 4],
        ]);
        // Same continuous recording — take selection never mints new media.
        expect(out[0]!.id).toBe('rec');
        expect(out[0]!.audioBufferId).toBe('rec-buf');
    });

    it('folds each fragment’s displacement from the media origin into the audio clip’s own offset', () => {
        // One flat take over a slipped clip, one region in the middle. Every
        // consumer enters the media at the fragment's own start beat using the
        // offset field alone, so each of the three fragments must carry its own
        // distance from the media origin — the region included. The region used
        // to pass the clip's slip offset straight through and therefore played
        // the clip's first two beats again, two beats late.
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        // No `sourceOffsetBeats`: flat recordings, manual takes,
                        // and projects predating the field all resolve here.
                        { id: 'take-1', clipId: 'src', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                    ],
                    activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'take-1' }],
                },
            ],
        };

        const source = testClip({ id: 'src', startBeat: 0, endBeat: 8, audioBufferId: 'buf', audioOffsetBeats: 0.5 });
        const out = resolveTrackClipsWithComping('t1', [source]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat, clip.audioOffsetBeats])).toEqual([
            [0, 2, 0, 0.5],
            [2, 4, 0, 2.5],
            [4, 8, 0, 4.5],
        ]);
        // The fragment sitting on the media origin is still exactly the
        // pre-field shape: nothing is added when there is nothing to displace.
        expect(out[0]).toStrictEqual({
            ...source,
            startBeat: 0,
            endBeat: 2,
            regionStartBeat: 0,
            regionEndBeat: 2,
            sourceStartBeat: 0,
        });
    });

    it('measures a region inside a loop pass from that pass’s own depth in the recording', () => {
        // The media origin sits behind the clip's start by the pass depth, so a
        // region one beat into the clip reads five beats into the buffer.
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        {
                            id: 'take-3',
                            clipId: 'rec',
                            name: 'Take 3',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                            sourceOffsetBeats: 4,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 1, endBeat: 3, takeId: 'take-3' }],
                },
            ],
        };

        const out = resolveTrackClipsWithComping('t1', [
            testClip({ id: 'rec', startBeat: 0, endBeat: 8, audioBufferId: 'rec-buf' }),
        ]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat, clip.audioOffsetBeats])).toEqual([
            [0, 1, 0, undefined],
            [1, 3, -4, 5],
            [3, 8, 0, 3],
        ]);
    });

    it('folds a MIDI fragment’s displacement into midiOffsetBeats and mints no audio offset', () => {
        // The native and offline MIDI projections read `midiOffsetBeats`
        // relative to the fragment's own start, and an audio offset on a MIDI
        // clip would be a field no consumer reads.
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [{ id: 'take-1', clipId: 'src', name: 'Take 1', startBeat: 0, endBeat: 8, selected: true }],
                    activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'take-1' }],
                },
            ],
        };

        const out = resolveTrackClipsWithComping('t1', [
            testClip({ id: 'src', type: 'midi', startBeat: 0, endBeat: 8, midiOffsetBeats: 1 }),
        ]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.midiOffsetBeats])).toEqual([
            [0, 2, 1],
            [2, 4, 3],
            [4, 8, 5],
        ]);
        expect(out.every((clip) => !Object.hasOwn(clip, 'audioOffsetBeats'))).toBe(true);
    });

    it('resolves only the selected: true take when activeCompRegions is empty', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                { id: 'take-2', clipId: 'clip-2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: true },
            ],
            activeCompRegions: [],
        };
        const clip1 = testClip({ id: 'clip-1', startBeat: 0, endBeat: 8 });
        const clip2 = testClip({ id: 'clip-2', startBeat: 0, endBeat: 8 });

        const resolved = resolveTrackClipsWithComping('t1', [clip1, clip2], { lanes: [lane] });
        expect(resolved.map((c) => c.id)).toEqual(['clip-2']);
    });

    it('prefers activeCompRegions over selected take when both exist', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-2', clipId: 'clip-2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-2' }],
        };
        const clip1 = testClip({ id: 'clip-1', startBeat: 0, endBeat: 8 });
        const clip2 = testClip({ id: 'clip-2', startBeat: 0, endBeat: 8 });

        const resolved = resolveTrackClipsWithComping('t1', [clip1, clip2], { lanes: [lane] });
        expect(resolved.map((c) => c.id)).toEqual(['clip-2']);
    });

    it('returns original clips unchanged when activeCompRegions is empty and no take is selected', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                {
                    id: 'take-1',
                    clipId: 'clip-1',
                    name: 'Take 1',
                    startBeat: 0,
                    endBeat: 8,
                    selected: false,
                    sourceOffsetBeats: 4,
                },
            ],
            activeCompRegions: [],
        };
        const clip1 = testClip({ id: 'clip-1', startBeat: 0, endBeat: 8, audioBufferId: 'b1' });
        const clip2 = testClip({ id: 'clip-2', startBeat: 0, endBeat: 8, audioBufferId: 'b2' });

        const resolved = resolveTrackClipsWithComping('t1', [clip1, clip2], { lanes: [lane] });
        expect(resolved.map((c) => [c.id, c.sourceStartBeat, c.audioOffsetBeats])).toEqual([
            ['clip-1', 0, undefined],
            ['clip-2', 0, undefined],
        ]);
    });

    it('plays all selected split fragments and masks competing clips when activeCompRegions is empty', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                { id: 'take-2-l', clipId: 'clip-2-l', name: 'Take 2 (L)', startBeat: 0, endBeat: 4, selected: true },
                { id: 'take-2-r', clipId: 'clip-2-r', name: 'Take 2 (R)', startBeat: 4, endBeat: 8, selected: true },
            ],
            activeCompRegions: [],
        };
        const clip1 = testClip({ id: 'clip-1', startBeat: 0, endBeat: 8, audioBufferId: 'b1' });
        const clip2L = testClip({ id: 'clip-2-l', startBeat: 0, endBeat: 4, audioBufferId: 'b2' });
        const clip2R = testClip({ id: 'clip-2-r', startBeat: 4, endBeat: 8, audioBufferId: 'b2', audioOffsetBeats: 4 });

        const resolved = resolveTrackClipsWithComping('t1', [clip1, clip2L, clip2R], { lanes: [lane] });
        expect(resolved.map((c) => [c.id, c.startBeat, c.endBeat, c.audioOffsetBeats])).toEqual([
            ['clip-2-l', 0, 4, undefined],
            ['clip-2-r', 4, 8, 4],
        ]);
    });

    it('ignores a selected take whose source clip is absent from the clips being resolved', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                {
                    id: 'orphan',
                    clipId: 'inactive',
                    name: 'Inactive alternative',
                    startBeat: 0,
                    endBeat: 8,
                    selected: true,
                },
            ],
            activeCompRegions: [],
        };
        const clip = testClip({ id: 'active', startBeat: 0, endBeat: 8, audioBufferId: 'b1' });

        const resolved = resolveTrackClipsWithComping('t1', [clip], { lanes: [lane] });

        expect(resolved.map((candidate) => [candidate.id, candidate.startBeat, candidate.endBeat])).toEqual([
            ['active', 0, 8],
        ]);
    });

    it('ignores a selected take that no longer overlaps its clip after a same-track move', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                {
                    id: 'moved-take',
                    clipId: 'moved',
                    name: 'Moved take',
                    startBeat: 0,
                    endBeat: 8,
                    selected: true,
                },
            ],
            activeCompRegions: [],
        };
        const moved = testClip({ id: 'moved', startBeat: 9, endBeat: 17, audioBufferId: 'b1' });
        const unrelated = testClip({ id: 'unrelated', startBeat: 0, endBeat: 8, audioBufferId: 'b2' });

        const resolved = resolveTrackClipsWithComping('t1', [moved, unrelated], { lanes: [lane] });

        expect(resolved.map((candidate) => [candidate.id, candidate.startBeat, candidate.endBeat])).toEqual([
            ['moved', 9, 17],
            ['unrelated', 0, 8],
        ]);
    });

    it('clamps an implicit selected take to a partially moved source clip so an unrelated clip in the vacated span still plays', () => {
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                {
                    id: 'moved-take',
                    clipId: 'moved',
                    name: 'Moved take',
                    startBeat: 0,
                    endBeat: 8,
                    selected: true,
                },
            ],
            activeCompRegions: [],
        };
        const moved = testClip({ id: 'moved', startBeat: 4, endBeat: 12, audioBufferId: 'b1' });
        const unrelated = testClip({ id: 'unrelated', startBeat: 0, endBeat: 4, audioBufferId: 'b2' });

        const resolved = resolveTrackClipsWithComping('t1', [moved, unrelated], { lanes: [lane] });

        expect(resolved.map((candidate) => [candidate.id, candidate.startBeat, candidate.endBeat])).toEqual([
            ['unrelated', 0, 4],
            ['moved', 4, 8],
            ['moved', 8, 12],
        ]);
    });
});
