import { describe, it, expect, vi, beforeEach } from 'vitest';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { captureTrackClipStates } from '../captureTrackClipStates';

function createMidiNote(id: string, pitch: number) {
    return { id, pitch, startBeat: 0, duration: 1, velocity: 100 };
}

function createMidiControlChange(id: string, value: number) {
    return { id, controller: 1, value, beat: 0, channel: 0 };
}

function createMidiPitchBend(id: string, value: number) {
    return { id, value, beat: 0, channel: 0 };
}

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    midiStoreValue: { value: null } as any,
    readClipSatelliteEntry: vi.fn((clipId: string): { clipId: string; gainEnvelope: unknown; warpState: unknown } => ({
        clipId,
        gainEnvelope: null,
        warpState: null,
    })),
    readClipScopedAutomationLanes: vi.fn(() => [] as unknown[]),
    readTrackMixerAutomationLanes: vi.fn(() => [] as unknown[]),
    captureRetiredTakeLanes: vi.fn(() => [] as unknown[]),
}));

vi.mock('../getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('#/modules/MIDI/stores', () => ({
    midiStore: {
        get value() {
            return mocks.midiStoreValue.value;
        },
    },
}));

vi.mock('../../stores/clipSatelliteState', () => ({
    readClipSatelliteEntry: mocks.readClipSatelliteEntry,
}));

vi.mock('../clip/readClipScopedAutomationLanes', () => ({
    readClipScopedAutomationLanes: mocks.readClipScopedAutomationLanes,
}));

vi.mock('../clip/readTrackMixerAutomationLanes', () => ({
    readTrackMixerAutomationLanes: mocks.readTrackMixerAutomationLanes,
}));

vi.mock('../comping/captureRetiredTakeLanes', () => ({
    captureRetiredTakeLanes: mocks.captureRetiredTakeLanes,
}));

/** `TrackDummy`'s track-level fields, as a collection rewrite would overwrite them. */
const TRACK_FIELDS = {
    kind: 'audio',
    devices: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
};

describe('captureTrackClipStates', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.midiStoreValue.value = null;
        mocks.readClipSatelliteEntry.mockImplementation((clipId: string) => ({
            clipId,
            gainEnvelope: null,
            warpState: null,
        }));
        mocks.readClipScopedAutomationLanes.mockReturnValue([]);
        mocks.readTrackMixerAutomationLanes.mockReturnValue([]);
        mocks.captureRetiredTakeLanes.mockReturnValue([]);
    });

    it('returns an empty array when the track store is unavailable', () => {
        mocks.getTrackStoreState.mockReturnValue(null);

        expect(captureTrackClipStates(['t1'])).toEqual([]);
    });

    it('skips track ids that do not exist in the live store', () => {
        const track = TrackDummy.create({ id: 't1', clips: [] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        expect(captureTrackClipStates(['t1', 'missing'])).toEqual([
            {
                trackId: 't1',
                clips: [],
                trackFields: TRACK_FIELDS,
                midiNotesByClipId: {},
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                clipSatellites: [],
                clipAutomationLanes: [],
            },
        ]);
    });

    it('captures every named track, including its clips and MIDI satellites, keyed by clip id', () => {
        const clipC1 = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi' });
        const clipC2 = ClipDummy.create({ id: 'c2', trackId: 't2', type: 'midi' });
        const trackOne = TrackDummy.create({ id: 't1', clips: [clipC1] });
        const trackTwo = TrackDummy.create({ id: 't2', clips: [clipC2] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [trackOne, trackTwo] });

        const noteC1 = createMidiNote('note-c1', 60);
        const noteC2 = createMidiNote('note-c2', 61);
        const ccC1 = createMidiControlChange('cc-c1', 10);
        const pitchBendC1 = createMidiPitchBend('pitch-bend-c1', 0);
        const unrelatedNote = createMidiNote('note-unrelated', 64);
        mocks.midiStoreValue.value = {
            notesByClipId: { c1: [noteC1], c2: [noteC2], unrelated: [unrelatedNote] },
            ccByClipId: { c1: [ccC1] },
            pitchBendByClipId: { c1: [pitchBendC1] },
        };

        const snapshots = captureTrackClipStates(['t1', 't2']);

        expect(snapshots).toEqual([
            {
                trackId: 't1',
                clips: [clipC1],
                trackFields: TRACK_FIELDS,
                midiNotesByClipId: { c1: [noteC1] },
                midiCcByClipId: { c1: [ccC1] },
                midiPitchBendByClipId: { c1: [pitchBendC1] },
                clipSatellites: [],
                clipAutomationLanes: [],
            },
            {
                trackId: 't2',
                clips: [clipC2],
                trackFields: TRACK_FIELDS,
                midiNotesByClipId: { c2: [noteC2] },
                midiCcByClipId: {},
                midiPitchBendByClipId: {},
                clipSatellites: [],
                clipAutomationLanes: [],
            },
        ]);
    });

    it('captures the track-level fields a collection rewrite overwrites', () => {
        // `flattenTrack` replaces all of these at once. Whatever stood here before the
        // rewrite is the only place undo can read them back from.
        const track = TrackDummy.create({
            id: 't1',
            kind: 'midi',
            clips: [],
            devices: [{ id: 'device-1' }] as never,
            frozen: true,
            frozenBufferId: 'buffer-1',
            freezeState: { status: 'frozen' },
            activeAlternativeId: 'alt-2',
            alternatives: [{ id: 'alt-2', name: 'Alternative 2', clips: [] }],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const [snapshot] = captureTrackClipStates(['t1']);

        expect(snapshot?.trackFields).toEqual({
            kind: 'midi',
            devices: [{ id: 'device-1' }],
            frozen: true,
            frozenBufferId: 'buffer-1',
            freezeState: { status: 'frozen' },
            activeAlternativeId: 'alt-2',
            alternatives: [{ id: 'alt-2', name: 'Alternative 2', clips: [] }],
        });
    });

    it('captures clip satellites and clip-scoped automation lanes for every clip on the track', () => {
        // `removeClip` runs `removeClipSatelliteData`, which deletes a clip's gain
        // envelope, its warp state and every automation lane keyed to it. Cut reaches
        // that path directly, so undoing a cut without these hands back a clip whose
        // drawn envelope and automation are gone for good.
        const clip = ClipDummy.create({ id: 'c1', trackId: 't1' });
        const track = TrackDummy.create({ id: 't1', clips: [clip] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const gainEnvelope = { clipId: 'c1', points: [{ id: 'g1', beatOffset: 0, gainDb: -6 }], enabled: true };
        mocks.readClipSatelliteEntry.mockImplementation((clipId: string) => ({
            clipId,
            gainEnvelope: clipId === 'c1' ? gainEnvelope : null,
            warpState: null,
        }));
        const lane = { id: 'lane-1', trackId: 't1', clipId: 'c1' };
        mocks.readClipScopedAutomationLanes.mockReturnValue([lane]);

        const [snapshot] = captureTrackClipStates(['t1']);

        expect(mocks.readClipScopedAutomationLanes).toHaveBeenCalledWith(['c1']);
        expect(snapshot?.clipSatellites).toEqual([{ clipId: 'c1', gainEnvelope, warpState: null }]);
        expect(snapshot?.clipAutomationLanes).toEqual([lane]);
        // Cloned, not aliased: the snapshot must not move when the live lane does.
        expect(snapshot?.clipAutomationLanes[0]).not.toBe(lane);
    });

    it('records no satellite entry for a clip that has none', () => {
        // A stored empty entry is not the same as no entry: restoring one would give a
        // clip an envelope it never had.
        const track = TrackDummy.create({ id: 't1', clips: [ClipDummy.create({ id: 'c1', trackId: 't1' })] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const [snapshot] = captureTrackClipStates(['t1']);

        expect(snapshot?.clipSatellites).toEqual([]);
    });

    it('carries the take lanes only the named retiring clips will lose', () => {
        const retiringClip = ClipDummy.create({ id: 'c1', trackId: 't1' });
        const untouchedClip = ClipDummy.create({ id: 'c2', trackId: 't1' });
        const track = TrackDummy.create({ id: 't1', clips: [retiringClip, untouchedClip] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });
        const retiredTakeLanes = [
            {
                laneIndex: 0,
                lane: {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [{ id: 'take-1', clipId: 'c1', name: 'Take 1', startBeat: 0, endBeat: 4, selected: false }],
                    activeCompRegions: [],
                },
            },
        ];
        mocks.captureRetiredTakeLanes.mockReturnValue(retiredTakeLanes);

        // `c3` is retiring but not this track's, and `c2` is this track's but not
        // retiring, so only the intersection may be captured: naming every track clip
        // or the whole retiring list would both be wrong.
        const [snapshot] = captureTrackClipStates(['t1'], ['c1', 'c3']);

        expect(mocks.captureRetiredTakeLanes).toHaveBeenCalledWith(['c1']);
        expect(snapshot?.retiredTakeLanes).toBe(retiredTakeLanes);
    });

    it('omits the take-lane capture when no clip is retiring', () => {
        const track = TrackDummy.create({ id: 't1', clips: [ClipDummy.create({ id: 'c1', trackId: 't1' })] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const [snapshot] = captureTrackClipStates(['t1']);

        // The key's absence is what tells the restore this route never retires
        // takes; an empty capture would look like a take-retiring route that found
        // none, whose redo must re-retire.
        expect(mocks.captureRetiredTakeLanes).not.toHaveBeenCalled();
        expect(snapshot !== undefined && 'retiredTakeLanes' in snapshot).toBe(false);
    });

    it('captures no take lane for a retiring clip this track does not own', () => {
        const track = TrackDummy.create({ id: 't1', clips: [ClipDummy.create({ id: 'c1', trackId: 't1' })] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const [snapshot] = captureTrackClipStates(['t1'], ['c-on-another-track']);

        expect(mocks.captureRetiredTakeLanes).not.toHaveBeenCalled();
        expect(snapshot !== undefined && 'retiredTakeLanes' in snapshot).toBe(false);
    });

    it('includes MIDI satellites owned by a hidden alternative lane, not just the active clips', () => {
        const activeClip = ClipDummy.create({ id: 'active', trackId: 't1', type: 'midi' });
        const hiddenClip = ClipDummy.create({ id: 'hidden', trackId: 't1', type: 'midi' });
        const track = TrackDummy.create({
            id: 't1',
            clips: [activeClip],
            alternatives: [{ id: 'alt-hidden', name: 'Hidden', clips: [hiddenClip] }],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const hiddenNote = createMidiNote('note-hidden', 62);
        mocks.midiStoreValue.value = {
            notesByClipId: { hidden: [hiddenNote] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        const [snapshot] = captureTrackClipStates(['t1']);

        expect(snapshot?.clips).toEqual([activeClip]);
        expect(snapshot?.midiNotesByClipId).toEqual({ hidden: [hiddenNote] });
    });

    it("captures nothing for a clip moved to another track that the active alternative's stale copy still names (#6665)", () => {
        // The active alternative's stored copy is refreshed only by a switch or a
        // create, so after `x` moved to `b` it still names `x`; `b` owns `x` now.
        const held = ClipDummy.create({ id: 'held', trackId: 'a', type: 'midi' });
        const trackA = TrackDummy.create({
            id: 'a',
            clips: [held],
            activeAlternativeId: 'alt-1',
            alternatives: [
                {
                    id: 'alt-1',
                    name: 'Alternative 1',
                    clips: [held, ClipDummy.create({ id: 'x', trackId: 'a', type: 'midi' })],
                },
                {
                    id: 'alt-2',
                    name: 'Alternative 2',
                    clips: [ClipDummy.create({ id: 'inactive', trackId: 'a', type: 'midi' })],
                },
            ],
        });
        const movedClip = ClipDummy.create({ id: 'x', trackId: 'b', type: 'midi' });
        const trackB = TrackDummy.create({ id: 'b', clips: [movedClip] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [trackA, trackB] });
        mocks.midiStoreValue.value = {
            notesByClipId: {
                held: [createMidiNote('note-held', 60)],
                inactive: [createMidiNote('note-inactive', 62)],
                x: [createMidiNote('note-x', 64)],
            },
            ccByClipId: { x: [createMidiControlChange('cc-x', 64)] },
            pitchBendByClipId: { x: [createMidiPitchBend('bend-x', 64)] },
        };
        const gainEnvelope = { clipId: 'x', points: [{ id: 'g1', beatOffset: 0, gainDb: -6 }], enabled: true };
        mocks.readClipSatelliteEntry.mockImplementation((clipId: string) => ({
            clipId,
            gainEnvelope: clipId === 'x' ? gainEnvelope : null,
            warpState: null,
        }));

        const [snapshot] = captureTrackClipStates(['a'], ['held', 'inactive', 'x']);

        expect(Object.keys(snapshot?.midiNotesByClipId ?? {}).sort()).toEqual(['held', 'inactive']);
        expect(snapshot?.midiCcByClipId).toEqual({});
        expect(snapshot?.midiPitchBendByClipId).toEqual({});
        expect(snapshot?.clipSatellites).toEqual([]);
        expect(mocks.readClipScopedAutomationLanes).toHaveBeenCalledWith(['held', 'inactive']);
        expect(mocks.captureRetiredTakeLanes).toHaveBeenCalledWith(['held', 'inactive']);
    });

    it('returns deep clones: mutating the result never reaches back into the live stores', () => {
        const clip = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi' });
        const track = TrackDummy.create({ id: 't1', clips: [clip] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        const note = createMidiNote('note-c1', 60);
        mocks.midiStoreValue.value = {
            notesByClipId: { c1: [note] },
            ccByClipId: {},
            pitchBendByClipId: {},
        };

        const [snapshot] = captureTrackClipStates(['t1']);
        if (!snapshot) {
            throw new Error('expected a snapshot');
        }

        expect(snapshot.clips[0]).not.toBe(clip);
        expect(snapshot.midiNotesByClipId.c1?.[0]).not.toBe(note);

        // Mutate the SOURCE rather than the snapshot: a snapshot that still tracks the
        // live objects would change with them, and driving it from this direction needs
        // no cast past the contract's deliberately narrow snapshot types.
        const captured = JSON.stringify(snapshot);
        clip.name = 'mutated';
        note.pitch = 999;

        expect(JSON.stringify(snapshot)).toBe(captured);
    });

    it('omits gain, pan, and mixerAutomationLanes unless includeMixerState is true', () => {
        const track = TrackDummy.create({ id: 't1', gain: 0.4, pan: -30, clips: [] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });
        mocks.readTrackMixerAutomationLanes.mockReturnValue([{ id: 'lane-gain', trackId: 't1', parameterId: 'gain' }]);

        const [defaultSnapshot] = captureTrackClipStates(['t1']);
        const [explicitFalseSnapshot] = captureTrackClipStates(['t1'], [], { includeMixerState: false });

        expect(mocks.readTrackMixerAutomationLanes).not.toHaveBeenCalled();
        for (const snapshot of [defaultSnapshot, explicitFalseSnapshot]) {
            expect(snapshot).toBeDefined();
            expect('gain' in snapshot!.trackFields).toBe(false);
            expect('pan' in snapshot!.trackFields).toBe(false);
            expect('mixerAutomationLanes' in snapshot!).toBe(false);
        }
    });

    it('captures cloned gain, pan, and track-level mixer automation lanes when includeMixerState is true', () => {
        const track = TrackDummy.create({ id: 't1', gain: 0.4, pan: -30, clips: [] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });
        const mixerLane = { id: 'lane-gain', trackId: 't1', parameterId: 'gain' };
        mocks.readTrackMixerAutomationLanes.mockReturnValue([mixerLane]);

        const [snapshot] = captureTrackClipStates(['t1'], [], { includeMixerState: true });

        expect(mocks.readTrackMixerAutomationLanes).toHaveBeenCalledWith('t1');
        expect(snapshot?.trackFields.gain).toBe(0.4);
        expect(snapshot?.trackFields.pan).toBe(-30);
        expect(snapshot?.mixerAutomationLanes).toEqual([mixerLane]);
        expect(snapshot?.mixerAutomationLanes?.[0]).not.toBe(mixerLane);
    });
});
