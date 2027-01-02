import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { TrackDummy } from '../../__tests__/TrackDummy';
import { __resetGainEnvelopesForTest, setEnvelope } from '../../stores/gainEnvelopeStore';
import { captureTrackRemovalSnapshot } from '../captureTrackRemovalSnapshot';

function createAutomationLane(id: string, trackId: string) {
    return {
        id,
        trackId,
        parameterId: `parameter-${id}`,
        parameterName: `Parameter ${id}`,
        points: [],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 1,
    };
}

function createMidiNote(id: string, pitch: number) {
    return { id, pitch, startBeat: 0, duration: 1, velocity: 100 };
}

function createMidiControlChange(id: string, value: number) {
    return { id, controller: 1, value, beat: 0, channel: 0 };
}

function createMidiPitchBend(id: string, value: number) {
    return { id, value, beat: 0, channel: 0 };
}

function createTakeLane(id: string, trackId: string) {
    return { id, trackId, takes: [], activeCompRegions: [] };
}

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    getAllSidechainRoutes: vi.fn(),
    automationStoreValue: { value: null } as any,
    modulationStoreValue: { value: null } as any,
    midiStoreValue: { value: null } as any,
    takeLaneStoreValue: { value: null } as any,
}));

vi.mock('../getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('#/modules/Automation/stores', () => ({
    automationStore: {
        get value() {
            return mocks.automationStoreValue.value;
        },
    },
    modulationStore: {
        get value() {
            return mocks.modulationStoreValue.value;
        },
    },
}));

vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: {
        get value() {
            return mocks.midiStoreValue.value;
        },
    },
}));

vi.mock('#/modules/Routing/useCases', () => ({
    getAllSidechainRoutes: mocks.getAllSidechainRoutes,
}));

vi.mock('../../stores/takeLaneStore', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
    },
}));

describe('captureTrackRemovalSnapshot', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.automationStoreValue.value = null;
        mocks.modulationStoreValue.value = null;
        mocks.midiStoreValue.value = null;
        mocks.takeLaneStoreValue.value = null;
        mocks.getAllSidechainRoutes.mockReturnValue([]);
    });

    it('returns null when the track does not exist', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        expect(captureTrackRemovalSnapshot('t1')).toBeNull();
    });

    it('fails preflight when a prior materialized comp action cannot be projected', () => {
        const track = TrackDummy.create({ id: 't1' });
        const malformedComp = {
            type: 'setCompRegion',
            payload: {
                laneId: 'take1',
                trackId: 't1',
                startBeat: 2,
                endBeat: 4,
                takeId: 'take-b',
                expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }],
                replacement: [{ startBeat: 1, endBeat: 4, takeId: 'take-b' }],
            },
        } satisfies AppAction;
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        expect(() => captureTrackRemovalSnapshot('t1', { actions: [malformedComp], actionIndex: 1 })).toThrow(
            'Could not project prior take-lane actions for track removal snapshot'
        );
    });

    it('fails preflight when the take-lane store is empty and a prior comp removal cannot be projected', () => {
        const track = TrackDummy.create({ id: 't1' });
        const removal = { type: 'removeCompRegion', payload: { trackId: 't1', startBeat: 2 } } satisfies AppAction;
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        expect(() => captureTrackRemovalSnapshot('t1', { actions: [removal], actionIndex: 1 })).toThrow(
            'Could not project prior take-lane actions for track removal snapshot'
        );
    });

    it('captures selection and comp state produced by the ordered action prefix', () => {
        const track = TrackDummy.create({ id: 't1' });
        const lane = {
            id: 'lane-1',
            trackId: 't1',
            takes: [
                { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
            ],
            activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-a' }],
        };
        const select = { type: 'selectTake', payload: { trackId: 't1', takeId: 'take-b' } } satisfies AppAction;
        const comp = {
            type: 'setCompRegion',
            payload: {
                laneId: lane.id,
                trackId: lane.trackId,
                startBeat: 2,
                endBeat: 4,
                takeId: 'take-b',
                expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }],
                replacement: [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }],
            },
        } satisfies AppAction;
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });
        mocks.takeLaneStoreValue.value = { lanes: [lane] };

        const snapshot = captureTrackRemovalSnapshot('t1', { actions: [select, comp], actionIndex: 2 });

        expect(snapshot?.takeLaneSnapshots).toEqual([
            {
                ...lane,
                takes: lane.takes.map((take) => ({ ...take, selected: take.id === 'take-b' })),
                activeCompRegions: [
                    { startBeat: 0, endBeat: 2, takeId: 'take-a' },
                    { startBeat: 2, endBeat: 4, takeId: 'take-b' },
                    { startBeat: 4, endBeat: 8, takeId: 'take-a' },
                ],
            },
        ]);
    });

    it('captures the full removal snapshot: routing, automation, midi, take lanes, sidechain, modulation', () => {
        const activeClip = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi' });
        const activeAlternativeClip = ClipDummy.create({ id: 'c2', trackId: 't1', type: 'midi' });
        const inactiveAlternativeClip = ClipDummy.create({ id: 'c3', trackId: 't1', type: 'midi' });
        const track = TrackDummy.create({
            id: 't1',
            name: 'Vocals',
            kind: 'midi',
            clips: [activeClip],
            activeAlternativeId: 'alt-active',
            alternatives: [
                { id: 'alt-active', name: 'Active', clips: [activeClip, activeAlternativeClip] },
                { id: 'alt-inactive', name: 'Inactive', clips: [inactiveAlternativeClip, activeClip] },
            ],
        });
        const routedSurvivor = TrackDummy.create({
            id: 't2',
            outputId: 't1',
            sends: [{ busId: 't1', level: 0.5, preFader: false }],
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [track, routedSurvivor],
            selectedTrackId: 't1',
        });

        const removedAutomationLane = createAutomationLane('l1', 't1');
        const unrelatedAutomationLane = createAutomationLane('l2', 't2');
        mocks.automationStoreValue.value = {
            lanes: [removedAutomationLane, unrelatedAutomationLane],
        };

        const noteC1 = createMidiNote('note-c1', 60);
        const noteC2 = createMidiNote('note-c2', 61);
        const noteC3 = createMidiNote('note-c3', 62);
        const unrelatedNote = createMidiNote('note-unrelated', 64);
        const ccC1 = createMidiControlChange('cc-c1', 10);
        const ccC2 = createMidiControlChange('cc-c2', 11);
        const ccC3 = createMidiControlChange('cc-c3', 12);
        const unrelatedCc = createMidiControlChange('cc-unrelated', 14);
        const pitchBendC1 = createMidiPitchBend('pitch-bend-c1', 0);
        const pitchBendC2 = createMidiPitchBend('pitch-bend-c2', 1);
        const pitchBendC3 = createMidiPitchBend('pitch-bend-c3', 2);
        const unrelatedPitchBend = createMidiPitchBend('pitch-bend-unrelated', 4);
        mocks.midiStoreValue.value = {
            notesByClipId: {
                c1: [noteC1],
                c2: [noteC2],
                c3: [noteC3],
                unrelated: [unrelatedNote],
            },
            ccByClipId: {
                c1: [ccC1],
                c2: [ccC2],
                c3: [ccC3],
                unrelated: [unrelatedCc],
            },
            pitchBendByClipId: {
                c1: [pitchBendC1],
                c2: [pitchBendC2],
                c3: [pitchBendC3],
                unrelated: [unrelatedPitchBend],
            },
        };

        const removedTakeLane = createTakeLane('take1', 't1');
        const unrelatedTakeLane = createTakeLane('take2', 't2');
        mocks.takeLaneStoreValue.value = {
            lanes: [removedTakeLane, unrelatedTakeLane],
        };
        const removedSidechainRoute = {
            id: 'sidechain-removed',
            sourceTrackId: 't2',
            targetTrackId: 't1',
            targetDeviceId: 'device-1',
            targetParameterId: 'threshold',
            gain: 0.75,
            tap: 'pre-fader' as const,
        };
        const unrelatedSidechainRoute = {
            ...removedSidechainRoute,
            id: 'sidechain-unrelated',
            targetTrackId: 't3',
        };
        mocks.getAllSidechainRoutes.mockReturnValue([removedSidechainRoute, unrelatedSidechainRoute]);
        const ownedModulator = {
            id: 'mod-owned',
            name: 'Owned LFO',
            trackId: 't1',
            kind: 'lfo',
            config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 1 },
            mappings: [],
            enabled: true,
        };
        const incomingMapping = {
            targetTrackId: 't1',
            targetDeviceId: 'device-1',
            targetParamId: 'cutoff',
            amount: 0.5,
        };
        mocks.modulationStoreValue.value = {
            modulators: [
                ownedModulator,
                {
                    ...ownedModulator,
                    id: 'mod-survivor',
                    trackId: 't2',
                    mappings: [incomingMapping, { ...incomingMapping, targetTrackId: 't3', targetParamId: 'gain' }],
                },
            ],
        };

        const snapshot = captureTrackRemovalSnapshot('t1');
        if (!snapshot) {
            throw new Error('expected a snapshot');
        }

        expect(snapshot.trackId).toBe('t1');
        expect(snapshot.trackSnapshot).toEqual(track);
        expect(snapshot.trackName).toBe(track.name);
        expect(snapshot.trackKind).toBe(track.kind);
        expect(snapshot.trackGain).toBe(track.gain);
        expect(snapshot.trackParentId).toBe(track.parentId);
        expect(snapshot.trackIndex).toBe(0);
        expect(snapshot.wasSelected).toBe(true);
        expect(snapshot.routingPatches).toEqual([
            {
                trackId: routedSurvivor.id,
                expected: { outputId: track.outputId, sends: [], midiOutputTrackId: null },
                replacement: {
                    outputId: routedSurvivor.outputId,
                    sends: routedSurvivor.sends,
                    midiOutputTrackId: routedSurvivor.midiOutputTrackId,
                },
            },
        ]);
        expect(snapshot.automationLaneSnapshots).toEqual([removedAutomationLane]);
        expect(snapshot.takeLaneSnapshots).toEqual([removedTakeLane]);
        // c2 sits only in the active alternative's stored copy, which is stale:
        // the track holds its own clips and the inactive alternative's.
        expect(snapshot.midiNotesByClipId).toEqual({
            c1: [noteC1],
            c3: [noteC3],
        });
        expect(snapshot.midiCcByClipId).toEqual({
            c1: [ccC1],
            c3: [ccC3],
        });
        expect(snapshot.midiPitchBendByClipId).toEqual({
            c1: [pitchBendC1],
            c3: [pitchBendC3],
        });
        expect(snapshot.sidechainRouteSnapshots).toEqual([removedSidechainRoute]);
        expect(snapshot.ownedModulatorSnapshots).toEqual([ownedModulator]);
        expect(snapshot.incomingModulationMappingSnapshots).toEqual([
            {
                modulatorId: 'mod-survivor',
                mapping: incomingMapping,
                targetOrder: [
                    { targetTrackId: 't1', targetDeviceId: 'device-1', targetParamId: 'cutoff' },
                    { targetTrackId: 't3', targetDeviceId: 'device-1', targetParamId: 'gain' },
                ],
            },
        ]);
        expect(snapshot.listOrder).toEqual({
            trackIds: ['t1', 't2'],
            automationLaneIds: [removedAutomationLane.id, unrelatedAutomationLane.id],
            takeLaneIds: ['take1', 'take2'],
            sidechainRouteIds: ['sidechain-removed', 'sidechain-unrelated'],
            modulatorIds: ['mod-owned', 'mod-survivor'],
        });
    });

    it('omits clip ids that have no midi data and skips automation when the store is empty', () => {
        const clipC1 = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi' });
        const clipC2 = ClipDummy.create({ id: 'c2', trackId: 't1', type: 'midi' });
        const track = TrackDummy.create({ id: 't1', name: 'Vocals', kind: 'midi', clips: [clipC1, clipC2] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

        mocks.automationStoreValue.value = null;

        const noteC1 = createMidiNote('note-c1', 60);
        const ccC1 = createMidiControlChange('cc-c1', 10);
        const pitchBendC1 = createMidiPitchBend('pitch-bend-c1', 0);
        mocks.midiStoreValue.value = {
            notesByClipId: { c1: [noteC1] },
            ccByClipId: { c1: [ccC1] },
            pitchBendByClipId: { c1: [pitchBendC1] },
        };

        const snapshot = captureTrackRemovalSnapshot('t1');
        if (!snapshot) {
            throw new Error('expected a snapshot');
        }

        expect(snapshot.midiNotesByClipId).toEqual({ c1: [noteC1] });
        expect(snapshot.midiCcByClipId).toEqual({ c1: [ccC1] });
        expect(snapshot.midiPitchBendByClipId).toEqual({ c1: [pitchBendC1] });
        expect(snapshot.automationLaneSnapshots).toEqual([]);
    });

    it("carries none of a clip moved to another track that the active alternative's stale copy still names (#6613)", () => {
        const held = ClipDummy.create({ id: 'held', trackId: 'a', type: 'midi' });
        const inactive = ClipDummy.create({ id: 'inactive', trackId: 'a', type: 'midi' });
        const staleMoved = ClipDummy.create({ id: 'x', trackId: 'a', type: 'midi' });
        const trackA = TrackDummy.create({
            id: 'a',
            kind: 'midi',
            clips: [held],
            activeAlternativeId: 'alt-1',
            alternatives: [
                { id: 'alt-1', name: 'Active', clips: [held, staleMoved] },
                { id: 'alt-2', name: 'Inactive', clips: [inactive] },
            ],
        });
        const trackB = TrackDummy.create({
            id: 'b',
            kind: 'midi',
            clips: [ClipDummy.create({ id: 'x', trackId: 'b', type: 'midi' })],
        });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [trackA, trackB], selectedTrackId: null });
        const rows = (clipId: string) => ({
            note: createMidiNote(`note-${clipId}`, 60),
            cc: createMidiControlChange(`cc-${clipId}`, 10),
            bend: createMidiPitchBend(`bend-${clipId}`, 0),
        });
        const byClip = { held: rows('held'), inactive: rows('inactive'), x: rows('x') };
        mocks.midiStoreValue.value = {
            notesByClipId: { held: [byClip.held.note], inactive: [byClip.inactive.note], x: [byClip.x.note] },
            ccByClipId: { held: [byClip.held.cc], inactive: [byClip.inactive.cc], x: [byClip.x.cc] },
            pitchBendByClipId: { held: [byClip.held.bend], inactive: [byClip.inactive.bend], x: [byClip.x.bend] },
        };
        for (const clipId of ['held', 'inactive', 'x']) {
            setEnvelope(clipId, { clipId, points: [], enabled: true });
        }

        try {
            const snapshot = captureTrackRemovalSnapshot('a');
            if (!snapshot) {
                throw new Error('expected a snapshot');
            }

            expect(snapshot.midiNotesByClipId).toEqual({
                held: [byClip.held.note],
                inactive: [byClip.inactive.note],
            });
            expect(snapshot.midiCcByClipId).toEqual({ held: [byClip.held.cc], inactive: [byClip.inactive.cc] });
            expect(snapshot.midiPitchBendByClipId).toEqual({
                held: [byClip.held.bend],
                inactive: [byClip.inactive.bend],
            });
            expect(snapshot.clipSatellites.map((entry) => entry.clipId)).toEqual(['held', 'inactive']);
        } finally {
            __resetGainEnvelopesForTest();
        }
    });
});
