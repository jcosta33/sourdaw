import { describe, it, expect, vi } from 'vitest';

import { type MidiTakeSource } from '../../models/TakeLane';
import { type Clip } from '../../models/Track';
import { type TakeLaneStoreState } from '../../stores/takeLaneStore';
import { resolveClipsWithComping } from '../resolveComping';

const mocks = vi.hoisted(() => ({
    takeLaneStoreValue: { value: null as TakeLaneStoreState | null },
}));

vi.mock('../../stores/takeLaneStore', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
        set: vi.fn(),
    },
}));

function testClip(overrides: Partial<Clip> & Pick<Clip, 'id'>): Clip {
    return {
        trackId: 't1',
        name: 'c',
        startBeat: 0,
        endBeat: 8,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
        ...overrides,
    };
}

describe('resolveClipsWithComping', () => {
    it('filters half-open windows before copying ordinary clips without cropping survivors', () => {
        mocks.takeLaneStoreValue.value = null;
        const outside = testClip({ id: 'outside', startBeat: 8, endBeat: 10 });
        const copied = vi.fn(() => 'outside');
        Object.defineProperty(outside, 'name', { enumerable: true, get: copied });
        const clips = [
            testClip({ id: 'ends', startBeat: 0, endBeat: 2 }),
            testClip({ id: 'spans', startBeat: 1, endBeat: 7 }),
            outside,
        ];
        const result = resolveClipsWithComping('t1', clips, { fromBeat: 2, toBeat: 8 });
        expect(result.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([['spans', 1, 7]]);
        expect(copied).not.toHaveBeenCalled();
    });

    it('filters fully resolved active comp and base tiles without cropping them', () => {
        const source = {
            startBeat: 0,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0,
            audioLoopPassOriginBeat: 0,
            loopOriginBeat: 0,
            loopLength: 4,
        };
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane',
                    trackId: 't1',
                    takes: [{ id: 'take', clipId: 'audio', name: 'take', startBeat: 0, endBeat: 8, selected: true }],
                    activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'take' }],
                    baseGapAudioSources: [{ clipId: 'audio', startBeat: 4, endBeat: 8, audioSource: source }],
                },
            ],
        };
        const clips = [testClip({ id: 'audio', type: 'audio', audioBufferId: 'buffer', startBeat: 0, endBeat: 8 })];
        const full = resolveClipsWithComping('t1', clips);
        expect(full.length).toBeGreaterThan(1);
        expect(resolveClipsWithComping('t1', clips, { fromBeat: 3, toBeat: 5 })).toEqual(
            full.filter((clip) => clip.startBeat < 5 && clip.endBeat > 3)
        );
    });

    it('adds region bounds equal to clip bounds when lane store is empty', () => {
        mocks.takeLaneStoreValue.value = null;

        const clip = testClip({ id: 'a' });
        const out = resolveClipsWithComping('t1', [clip]);
        expect(out).toHaveLength(1);
        expect(out[0]!.regionStartBeat).toBe(0);
        expect(out[0]!.regionEndBeat).toBe(8);
        expect(out[0]!.sourceStartBeat).toBe(0);
        expect(out[0]!.id).toBe('a');
    });

    it('adds region bounds equal to clip bounds when track has no lane', () => {
        mocks.takeLaneStoreValue.value = { lanes: [] };

        const clip = testClip({ id: 'b' });
        const out = resolveClipsWithComping('t1', [clip]);
        expect(out).toHaveLength(1);
        expect(out[0]!.regionStartBeat).toBe(clip.startBeat);
        expect(out[0]!.regionEndBeat).toBe(clip.endBeat);
        expect(out[0]!.sourceStartBeat).toBe(clip.startBeat);
    });

    it('retains the source start when comping segments a loop', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        {
                            id: 'take-1',
                            clipId: 'loop',
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 4, endBeat: 6, takeId: 'take-1' }],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'loop', startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 2 }),
        ]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat])).toEqual([
            [0, 4, 0],
            [4, 6, 0],
            [6, 8, 0],
        ]);
    });

    it('resolves promoted take playback with offset/sourceOffsetBeats when activeCompRegions is empty', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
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
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'rec', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'buf-rec' }),
        ]);

        expect(out.map((c) => [c.startBeat, c.endBeat, c.sourceStartBeat, c.audioOffsetBeats])).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 4],
        ]);
    });

    it('skips regions whose take is missing and regions whose source clip is absent', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        // take-resolved exists for 'src'; the 'orphan-take' id has no take.
                        { id: 'take-src', clipId: 'src', name: 'Src', startBeat: 0, endBeat: 8, selected: true },
                    ],
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'orphan-take' }, // no matching take -> skipped
                        { startBeat: 0, endBeat: 4, takeId: 'take-src' }, // source clip 'src' not passed -> skipped
                    ],
                },
            ],
        };

        // Pass a clip that none of the regions reference.
        const out = resolveClipsWithComping('t1', [testClip({ id: 'other', startBeat: 0, endBeat: 8 })]);

        // No region resolves; the passed clip falls through as a whole gap.
        expect(out.map((c) => c.id)).toEqual(['other']);
    });

    it('skips regions that do not overlap their source clip', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [{ id: 'take-src', clipId: 'src', name: 'Src', startBeat: 0, endBeat: 8, selected: true }],
                    activeCompRegions: [
                        // Region lies entirely outside the source clip [0,8): no overlap.
                        { startBeat: 20, endBeat: 24, takeId: 'take-src' },
                    ],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [testClip({ id: 'src', startBeat: 0, endBeat: 8 })]);

        // The non-overlapping region is skipped; the clip falls through as a gap.
        expect(out.map((c) => [c.id, c.startBeat, c.endBeat])).toEqual([['src', 0, 8]]);
    });

    it('ignores comp regions that fall entirely outside a clip when computing gaps', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [{ id: 'take-src', clipId: 'src', name: 'Src', startBeat: 0, endBeat: 8, selected: true }],
                    activeCompRegions: [
                        // Region covers [2,4) inside the clip — resolves to a segment.
                        { startBeat: 2, endBeat: 4, takeId: 'take-src' },
                        // Disjoint region far outside the clip [0,8) — must be ignored.
                        { startBeat: 100, endBeat: 200, takeId: 'take-src' },
                    ],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [testClip({ id: 'src', startBeat: 0, endBeat: 8 })]);

        // Resolved segment [2,4) plus gap segments [0,2) and [4,8); the disjoint
        // region contributes nothing.
        const spans = out.map((c): [number, number] => [c.startBeat, c.endBeat]);
        spans.sort((a, b) => a[0] - b[0]);
        expect(spans).toEqual([
            [0, 2],
            [2, 4],
            [4, 8],
        ]);
    });

    it('emits no gap segment when comp regions fully cover a clip', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [{ id: 'take-src', clipId: 'src', name: 'Src', startBeat: 0, endBeat: 8, selected: true }],
                    // A single region spanning the whole clip leaves no uncovered tail.
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-src' }],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [testClip({ id: 'src', startBeat: 0, endBeat: 8 })]);

        // Exactly the one resolved segment; no trailing gap is synthesized.
        expect(out).toHaveLength(1);
        expect(out[0]!.startBeat).toBe(0);
        expect(out[0]!.endBeat).toBe(8);
    });

    it('resolves each loop-recorded take to its own pass, and enters the uncovered tail at the tail’s own beat', () => {
        // Two complete loop passes recorded into ONE continuous clip: every
        // wrap take references the same clipId and the same loop bounds, and
        // only `sourceOffsetBeats` distinguishes which pass's PCM it addresses.
        // Sentinel PCM: pass 1 fills buffer beats [0,4) with A, pass 2 fills
        // [4,8) with B — choosing take-3 must resolve the segment that reads
        // B (four beats into the source), not A.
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

        const recording = testClip({ id: 'rec', type: 'audio', startBeat: 0, endBeat: 8, audioBufferId: 'rec-buf' });
        const out = resolveClipsWithComping('t1', [recording]);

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

    it('resolves a first-pass loop take at the clip origin like a flat take, displacing only the tail', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        // The take `startRecording` mints: no offset field, and
                        // the wrap take of pass 1 carrying the explicit origin.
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
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'take-2' }],
                },
            ],
        };

        const recording = testClip({
            id: 'rec',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'rec-buf',
            audioOffsetBeats: 0.5,
        });
        const out = resolveClipsWithComping('t1', [recording]);

        // The chosen segment reads exactly like a flat take at the clip
        // origin; the clip's own slip offset passes through untouched. The
        // uncovered tail starts four beats later, so it adds those four beats
        // to that same slip offset — it used to keep 0.5 and replay the first
        // four beats of the pass a second time.
        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat, clip.audioOffsetBeats])).toEqual([
            [0, 4, 0, 0.5],
            [4, 8, 0, 4.5],
        ]);
    });

    it('keeps a partial final pass readable through the whole-recording take', () => {
        // Two full passes plus a partial third: the finalized whole-recording
        // take (no offset) still resolves a comp region against the clip
        // origin — the first occurrence — while the buffer holds all of it.
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'rec', name: 'Take 1', startBeat: 0, endBeat: 10, selected: false },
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
                    activeCompRegions: [
                        { startBeat: 0, endBeat: 4, takeId: 'take-1' },
                        { startBeat: 4, endBeat: 8, takeId: 'take-3' },
                    ],
                },
            ],
        };

        const recording = testClip({ id: 'rec', type: 'audio', startBeat: 0, endBeat: 10, audioBufferId: 'rec-buf' });
        const out = resolveClipsWithComping('t1', [recording]);

        // Both comp regions resolve to their own take's pass, and the partial
        // pass's uncovered tail [8,10) falls through as a gap reading the clip
        // origin.
        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat])).toEqual([
            [0, 4, 0],
            [4, 8, -4],
            [8, 10, 0],
        ]);
    });

    it('folds each fragment’s displacement from the media origin into the audio clip’s own offset', () => {
        // One flat take over a slipped clip, one region in the middle. Every
        // consumer enters the media at the fragment's own start beat using the
        // offset field alone, so each of the three fragments must carry its own
        // distance from the media origin — the region included.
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

        const source = testClip({
            id: 'src',
            type: 'audio',
            startBeat: 0,
            endBeat: 8,
            audioBufferId: 'buf',
            audioOffsetBeats: 0.5,
        });
        const out = resolveClipsWithComping('t1', [source]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat, clip.audioOffsetBeats])).toEqual([
            [0, 2, 0, 0.5],
            [2, 4, 0, 2.5],
            [4, 8, 0, 4.5],
        ]);
        // The fragment sitting on the media origin is the pre-fold shape
        // exactly: nothing is added when there is nothing to displace.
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

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'rec', type: 'audio', startBeat: 0, endBeat: 8, audioBufferId: 'rec-buf' }),
        ]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.sourceStartBeat, clip.audioOffsetBeats])).toEqual([
            [0, 1, 0, undefined],
            [1, 3, -4, 5],
            [3, 8, 0, 3],
        ]);
    });

    it('folds a MIDI fragment’s displacement into midiOffsetBeats and mints no audio offset', () => {
        // `scheduleMidiNotes` and the groove projection both read
        // `midiOffsetBeats` relative to the fragment's own start, and an audio
        // offset on a MIDI clip would be a field no consumer reads.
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

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'src', type: 'midi', startBeat: 0, endBeat: 8, midiOffsetBeats: 1 }),
        ]);

        expect(out.map((clip) => [clip.startBeat, clip.endBeat, clip.midiOffsetBeats])).toEqual([
            [0, 2, 1],
            [2, 4, 3],
            [4, 8, 5],
        ]);
        expect(out.every((clip) => !Object.hasOwn(clip, 'audioOffsetBeats'))).toBe(true);
    });

    it('carries only the selected fragment’s frozen MIDI owner and original row identity', () => {
        const source: MidiTakeSource = {
            sourceClipId: 'original',
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'original-row', pitch: 60, startBeat: 5, duration: 1, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        {
                            id: 'selected',
                            clipId: 'right',
                            name: 'Selected',
                            startBeat: 0,
                            endBeat: 8,
                            selected: true,
                            midiSource: source,
                        },
                        {
                            id: 'unselected',
                            clipId: 'right',
                            name: 'Unselected',
                            startBeat: 0,
                            endBeat: 8,
                            selected: false,
                            midiSource: source,
                        },
                    ],
                    activeCompRegions: [{ startBeat: 2, endBeat: 4, takeId: 'selected' }],
                },
            ],
        };

        const programme = resolveClipsWithComping('t1', [testClip({ id: 'right', startBeat: 0, endBeat: 8 })]);

        expect(programme.map((clip) => [clip.startBeat, clip.endBeat, clip.midiTakeId])).toEqual([
            [0, 2, undefined],
            [2, 4, 'selected'],
            [4, 8, undefined],
        ]);
        expect(programme[1]?.midiTakeSource?.sourceClipId).toBe('original');
        expect(programme[1]?.midiTakeSource?.rows.notes.value.map((note) => note.id)).toEqual(['original-row']);
    });

    it('resolves only the selected: true take when activeCompRegions is empty', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'c1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        { id: 'take-2', clipId: 'c2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: true },
                    ],
                    activeCompRegions: [],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'c1', startBeat: 0, endBeat: 8 }),
            testClip({ id: 'c2', startBeat: 0, endBeat: 8 }),
        ]);
        expect(out.map((c) => c.id)).toEqual(['c2']);
    });

    it('prefers activeCompRegions over selected take when both exist', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'c1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: true },
                        { id: 'take-2', clipId: 'c2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: false },
                    ],
                    activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-2' }],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'c1', startBeat: 0, endBeat: 8 }),
            testClip({ id: 'c2', startBeat: 0, endBeat: 8 }),
        ]);
        expect(out.map((c) => c.id)).toEqual(['c2']);
    });

    it('returns original clips unchanged when activeCompRegions is empty and no take is selected', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        {
                            id: 'take-1',
                            clipId: 'c1',
                            name: 'Take 1',
                            startBeat: 0,
                            endBeat: 8,
                            selected: false,
                            sourceOffsetBeats: 4,
                        },
                    ],
                    activeCompRegions: [],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'c1', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'b1' }),
            testClip({ id: 'c2', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'b2' }),
        ]);
        expect(out.map((c) => [c.id, c.sourceStartBeat, c.audioOffsetBeats])).toEqual([
            ['c1', 0, undefined],
            ['c2', 0, undefined],
        ]);
    });

    it('plays all selected split fragments and masks competing clips when activeCompRegions is empty', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'c1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        {
                            id: 'take-2-l',
                            clipId: 'c2-l',
                            name: 'Take 2 (L)',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                        },
                        {
                            id: 'take-2-r',
                            clipId: 'c2-r',
                            name: 'Take 2 (R)',
                            startBeat: 4,
                            endBeat: 8,
                            selected: true,
                        },
                    ],
                    activeCompRegions: [],
                },
            ],
        };

        const out = resolveClipsWithComping('t1', [
            testClip({ id: 'c1', startBeat: 0, endBeat: 8, type: 'audio', audioBufferId: 'b1' }),
            testClip({ id: 'c2-l', startBeat: 0, endBeat: 4, type: 'audio', audioBufferId: 'b2' }),
            testClip({ id: 'c2-r', startBeat: 4, endBeat: 8, type: 'audio', audioBufferId: 'b2', audioOffsetBeats: 4 }),
        ]);

        expect(out.map((c) => [c.id, c.startBeat, c.endBeat, c.audioOffsetBeats])).toEqual([
            ['c2-l', 0, 4, undefined],
            ['c2-r', 4, 8, 4],
        ]);
    });

    it('ignores a selected take whose source clip is absent from the clips being resolved', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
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
                },
            ],
        };
        const clip = testClip({ id: 'active', type: 'audio', startBeat: 0, endBeat: 8, audioBufferId: 'b1' });

        const out = resolveClipsWithComping('t1', [clip]);

        expect(out.map((candidate) => [candidate.id, candidate.startBeat, candidate.endBeat])).toEqual([
            ['active', 0, 8],
        ]);
    });

    it('ignores a selected take that no longer overlaps its clip after a same-track move', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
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
                },
            ],
        };
        const moved = testClip({ id: 'moved', type: 'audio', startBeat: 9, endBeat: 17, audioBufferId: 'b1' });
        const unrelated = testClip({ id: 'unrelated', type: 'audio', startBeat: 0, endBeat: 8, audioBufferId: 'b2' });

        const out = resolveClipsWithComping('t1', [moved, unrelated]);

        expect(out.map((candidate) => [candidate.id, candidate.startBeat, candidate.endBeat])).toEqual([
            ['moved', 9, 17],
            ['unrelated', 0, 8],
        ]);
    });

    it('clamps an implicit selected take to a partially moved source clip so an unrelated clip in the vacated span still plays', () => {
        mocks.takeLaneStoreValue.value = {
            lanes: [
                {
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
                },
            ],
        };
        const moved = testClip({ id: 'moved', type: 'audio', startBeat: 4, endBeat: 12, audioBufferId: 'b1' });
        const unrelated = testClip({ id: 'unrelated', type: 'audio', startBeat: 0, endBeat: 4, audioBufferId: 'b2' });

        const out = resolveClipsWithComping('t1', [moved, unrelated]);

        expect(out.map((candidate) => [candidate.id, candidate.startBeat, candidate.endBeat])).toEqual([
            ['unrelated', 0, 4],
            ['moved', 4, 8],
            ['moved', 8, 12],
        ]);
    });
});
