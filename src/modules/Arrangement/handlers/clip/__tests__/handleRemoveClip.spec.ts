import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

import { undoHistoryStore } from '#/modules/Command/stores';
import { LEGACY_MIDI_PROBABILITY_SEED, type MidiStoreState } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { type rippleDeleteClips } from '../../../useCases/rippleDelete/rippleDeleteClips';
import { handleRemoveClip } from '../handleRemoveClip';

type RippleDeleteInput = Parameters<typeof rippleDeleteClips>[0];
type RippleDeleteResult = NonNullable<ReturnType<typeof rippleDeleteClips>>;
type TestClip = RippleDeleteResult['removedClips'][number];

type TestTrackState = {
    tracks: { id: string; clips: TestClip[] }[];
};

type CreateTestClipInput = {
    id: string;
    startBeat: number;
    endBeat: number;
};

function createTestClip({ id, startBeat, endBeat }: CreateTestClipInput): TestClip {
    return {
        id,
        trackId: 't1',
        name: `Clip ${id}`,
        startBeat,
        endBeat,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn<() => TestTrackState | null>(),
    removeClip: vi.fn<(clipId: string) => void>(),
    planRippleDelete: vi.fn<(input: RippleDeleteInput) => RippleDeleteResult | null>(),
    rippleDeleteClips: vi.fn<typeof rippleDeleteClips>(),
    getMidiStoreState: vi.fn<() => MidiStoreState | null>(),
    removeMidiClipData: vi.fn<(clipIds: readonly string[]) => void>(),
    readClipSatelliteEntry: vi.fn(),
    readClipScopedAutomationLanes: vi.fn(),
    timelineEditingStore: { value: { rippleEditing: false } },
    witness: 'before',
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/clip/removeClip', () => ({
    removeClip: mocks.removeClip,
}));

vi.mock('../../../useCases/rippleDelete/planRippleDelete', () => ({
    planRippleDelete: mocks.planRippleDelete,
}));

vi.mock('../../../useCases/rippleDelete/rippleDeleteClips', () => ({
    rippleDeleteClips: mocks.rippleDeleteClips,
}));

vi.mock('../../../stores/timelineEditingStore', () => ({ timelineEditingStore: mocks.timelineEditingStore }));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeAppAction: vi.fn(),
    executeUserAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
    getExecutableAppActionEffect: vi.fn(),
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    commandSourcePublicationMatches: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').commandSourcePublicationMatches
    >(() => false),
    stageCommandSourcePublication: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').stageCommandSourcePublication
    >(() => () => undefined),
    captureProjectRootIdentity: vi.fn<typeof import('#/modules/CrdtDocument/useCases').captureProjectRootIdentity>(
        () => 'document-identity'
    ),
    subscribeToCrdtChanges: vi.fn<typeof import('#/modules/CrdtDocument/useCases').subscribeToCrdtChanges>(
        () => () => {}
    ),
    hasForeignPendingProjectWrites: vi.fn(() => false),
    captureDurableDocumentWitness: vi.fn(() => mocks.witness),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectIdentity: vi.fn<() => string>(() => 'document-identity'),
    readOwnedProjectPublications: vi.fn(() => []),
    getCrdtDoc: vi.fn(() => ({})),
    getCrdtDocIds: vi.fn(() => ['root']),
}));

vi.mock('#/modules/MIDI/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');
    return {
        getNotesForClip: vi.fn(() => []),
        isExactMidiClipDataActionSnapshot: actual.isExactMidiClipDataActionSnapshot,
        decodeMidiClipDataSnapshots: actual.decodeMidiClipDataSnapshots,
        getMidiStoreState: mocks.getMidiStoreState,
        removeMidiClipData: mocks.removeMidiClipData,
    };
});

vi.mock('../../../stores/clipSatelliteState', () => ({
    readClipSatelliteEntry: mocks.readClipSatelliteEntry,
}));

vi.mock('../../../useCases/clip/readClipScopedAutomationLanes', () => ({
    readClipScopedAutomationLanes: mocks.readClipScopedAutomationLanes,
}));

describe('handleRemoveClip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.timelineEditingStore.value = { rippleEditing: false };
        mocks.witness = 'before';
        mocks.getTrackStoreState.mockReturnValue(null);
        mocks.planRippleDelete.mockReturnValue(null);
        mocks.rippleDeleteClips.mockReturnValue(null);
        mocks.getMidiStoreState.mockReturnValue(null);
        mocks.readClipSatelliteEntry.mockImplementation((clipId: string) => ({
            clipId,
            gainEnvelope: null,
            warpState: null,
        }));
        mocks.readClipScopedAutomationLanes.mockReturnValue([]);
    });

    afterEach(() => {
        undoHistoryStore.set({ past: [], future: [] });
        takeLaneStore.set({ lanes: [] });
    });

    it('publishes the actual producer mode only after its commit, not the earlier description', async () => {
        const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] });
        const action = { type: 'removeClip' as const, payload: Object.freeze({ clipId: 'c1' }) };
        const description = handleRemoveClip.describe(action);
        expect(description.redoAction).toEqual(action);
        expect(description.redoAction?.payload).not.toBe(action.payload);
        mocks.timelineEditingStore.value = { rippleEditing: true };
        const result = handleRemoveClip.execute(action);
        expect(mocks.rippleDeleteClips).toHaveBeenCalledWith({ trackId: 't1', clipIds: ['c1'], ripple: true });
        expect(description.redoAction).toEqual(action);
        if (!result || !('afterCommit' in result)) {
            throw new Error('Expected staged committed mode capture');
        }
        mocks.witness = 'after';
        await result.afterCommit?.();
        expect(description.redoAction).toEqual({ type: 'removeClip', payload: { clipId: 'c1', ripple: true } });
        expect(action.payload).toEqual({ clipId: 'c1' });
        expect(mocks.timelineEditingStore.value.rippleEditing).toBe(true);
    });

    describe('execute', () => {
        it('returns no-write when track state is missing', () => {
            const result = handleRemoveClip.execute({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(result).toEqual({ status: 'no-write' });
            expect(mocks.removeClip).not.toHaveBeenCalled();
            expect(mocks.rippleDeleteClips).not.toHaveBeenCalled();
            expect(mocks.removeMidiClipData).not.toHaveBeenCalled();
        });

        it('returns no-write when the clip is not found in tracks', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [] }] });

            const result = handleRemoveClip.execute({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(result).toEqual({ status: 'no-write' });
            expect(mocks.removeClip).not.toHaveBeenCalled();
            expect(mocks.rippleDeleteClips).not.toHaveBeenCalled();
            expect(mocks.removeMidiClipData).not.toHaveBeenCalled();
        });

        it('attempts ripple delete and falls back to regular remove if ripple returns null', () => {
            const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [clip] }],
            });

            const result = handleRemoveClip.execute({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(result).toBeUndefined();
            expect(mocks.rippleDeleteClips).toHaveBeenCalledWith({ trackId: 't1', clipIds: ['c1'], ripple: false });
            expect(mocks.removeClip).toHaveBeenCalledTimes(1);
            expect(mocks.removeClip).toHaveBeenCalledWith('c1');
            expect(mocks.removeMidiClipData).not.toHaveBeenCalled();
        });

        it('surfaces a stale false ripple result instead of silently taking the fallback', () => {
            const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] });
            // @ts-expect-error -- Regression injects the retired boolean result outside the object|null contract.
            mocks.rippleDeleteClips.mockReturnValue(false);

            expect(() => handleRemoveClip.execute({ type: 'removeClip', payload: { clipId: 'c1' } })).toThrow();
            expect(mocks.removeClip).not.toHaveBeenCalled();
            expect(mocks.removeMidiClipData).not.toHaveBeenCalled();
        });

        it('cleans every ripple-removed clip in one MIDI owner call after the ripple mutation', () => {
            const clip1 = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            const clip2 = createTestClip({ id: 'c2', startBeat: 1, endBeat: 2 });
            const removedClips: TestClip[] = [clip1, clip2];
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip1] }] });
            mocks.rippleDeleteClips.mockReturnValue({
                removedClips,
                shiftedClips: [],
                clipSatellites: [],
                clipAutomationLanes: [],
                retiredTakeLanes: [],
            });

            const result = handleRemoveClip.execute({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(result).toBeUndefined();
            expect(mocks.rippleDeleteClips).toHaveBeenCalledWith({ trackId: 't1', clipIds: ['c1'], ripple: false });
            expect(mocks.removeClip).not.toHaveBeenCalled();
            expect(mocks.removeMidiClipData).toHaveBeenCalledTimes(1);
            expect(mocks.removeMidiClipData).toHaveBeenCalledWith(['c1', 'c2']);

            const rippleMutationOrder = mocks.rippleDeleteClips.mock.invocationCallOrder[0] ?? 0;
            const midiCleanupOrder = mocks.removeMidiClipData.mock.invocationCallOrder[0] ?? 0;
            expect(rippleMutationOrder).toBeLessThan(midiCleanupOrder);
        });
    });

    describe('describe', () => {
        it('returns simple label if state or clip is missing', () => {
            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });
            expect(desc).toEqual({ label: 'Remove clip' });
        });

        it('returns simple label when state exists but no track owns the clip', () => {
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', clips: [createTestClip({ id: 'other', startBeat: 0, endBeat: 1 })] }],
            });

            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(desc).toEqual({ label: 'Remove clip' });
        });

        it('uses the exact clip name in the execution receipt label', () => {
            const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] });

            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(desc.label).toBe('Remove clip "Clip c1"');
        });

        it('omits the ripple plan when ripple editing yields no plan', () => {
            const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] });
            mocks.planRippleDelete.mockReturnValue(null);

            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });

            if (!desc.inverseAction || desc.inverseAction.type !== 'restoreClip') {
                throw new Error('Expected a restoreClip inverse action');
            }
            expect(desc.inverseAction.payload.ripplePlan).toBeNull();
        });

        it('captures the removed clip gain envelope, warp state, and automation lanes into the ripple plan', () => {
            const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] });
            mocks.planRippleDelete.mockReturnValue({
                removedClips: [createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 })],
                shiftedClips: [],
                clipSatellites: [],
                clipAutomationLanes: [],
                retiredTakeLanes: [],
            });
            const gainEnvelope = { clipId: 'c1', points: [{ id: 'p1', beatOffset: 0, gainDb: -6 }], enabled: true };
            mocks.readClipSatelliteEntry.mockReturnValue({ clipId: 'c1', gainEnvelope, warpState: null });
            const lane = { id: 'lane-1', clipId: 'c1' };
            mocks.readClipScopedAutomationLanes.mockReturnValue([lane]);

            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });

            if (!desc.inverseAction || desc.inverseAction.type !== 'restoreClip') {
                throw new Error('Expected a restoreClip inverse action');
            }
            expect(desc.inverseAction.payload.ripplePlan?.clipSatellites).toEqual([
                { clipId: 'c1', gainEnvelope, warpState: null },
            ]);
            expect(desc.inverseAction.payload.ripplePlan?.clipAutomationLanes).toEqual([lane]);
        });

        it('records null MIDI snapshots when the clip has no MIDI data', () => {
            const clip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [clip] }] });
            mocks.planRippleDelete.mockReturnValue({
                removedClips: [createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 })],
                shiftedClips: [],
                clipSatellites: [],
                clipAutomationLanes: [],
                retiredTakeLanes: [],
            });
            // No MIDI store -> every snapshot falls through to null.
            mocks.getMidiStoreState.mockReturnValue(null);

            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });

            if (!desc.inverseAction || desc.inverseAction.type !== 'restoreClip') {
                throw new Error('Expected a restoreClip inverse action');
            }
            expect(desc.inverseAction.payload.midiNotesSnapshot).toBeNull();
            expect(desc.inverseAction.payload.midiCcSnapshot).toBeNull();
            expect(desc.inverseAction.payload.midiPitchBendSnapshot).toBeNull();
        });

        it('returns inverse action with full clip and MIDI snapshots', () => {
            const mockClip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            const rippleRemovedClip = createTestClip({ id: 'c1', startBeat: 0, endBeat: 1 });
            const rippleShift = { clipId: 'c2', origStartBeat: 1, origEndBeat: 2, automationDelta: -1 };
            const ripplePlanSource = {
                removedClips: [rippleRemovedClip],
                shiftedClips: [rippleShift],
                clipSatellites: [],
                clipAutomationLanes: [],
            };
            mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', clips: [mockClip] }] });
            mocks.planRippleDelete.mockReturnValue({ ...ripplePlanSource, retiredTakeLanes: [] });

            const mockMidiNote = { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 };
            const mockMidiCc = { id: 'cc1', controller: 1, value: 64, beat: 0.5, channel: 1 };
            const mockMidiPitchBend = { id: 'pb1', value: 256, beat: 0.75, channel: 1 };
            const mockMidiNotes = [mockMidiNote];
            const mockMidiCcs = [mockMidiCc];
            const mockMidiPitchBends = [mockMidiPitchBend];
            mocks.getMidiStoreState.mockReturnValue({
                probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
                notesByClipId: { c1: mockMidiNotes },
                ccByClipId: { c1: mockMidiCcs },
                pitchBendByClipId: { c1: mockMidiPitchBends },
            });
            // A real take names the removed clip, so the capture the inverse carries
            // is distinguishable from no capture at all.
            const capturedLane = {
                id: 'lane-1',
                trackId: 't1',
                takes: [{ id: 'take-1', clipId: 'c1', name: 'Take 1', startBeat: 0, endBeat: 4, selected: false }],
                activeCompRegions: [],
            };
            takeLaneStore.set({ lanes: [capturedLane] });

            const desc = handleRemoveClip.describe({ type: 'removeClip', payload: { clipId: 'c1' } });

            expect(desc.label).toBe('Remove clip "Clip c1"');
            expect(mocks.getMidiStoreState).toHaveBeenCalledTimes(1);

            if (!desc.inverseAction || desc.inverseAction.type !== 'restoreClip') {
                throw new Error('Expected a restoreClip inverse action');
            }

            expect(desc.inverseAction.payload).toMatchObject({
                clipId: 'c1',
                trackId: 't1',
                clipSnapshot: mockClip,
                ripplePlan: ripplePlanSource,
                midiNotesSnapshot: mockMidiNotes,
                midiCcSnapshot: mockMidiCcs,
                midiPitchBendSnapshot: mockMidiPitchBends,
            });
            expect(desc.inverseAction.payload.retiredTakeLanes).toEqual([
                { laneIndex: 0, lane: capturedLane, retiredTakeIds: ['take-1'] },
            ]);
            expect(desc.inverseAction.payload.clipSnapshot).not.toBe(mockClip);
            expect(desc.inverseAction.payload.ripplePlan).not.toBe(ripplePlanSource);
            expect(desc.inverseAction.payload.ripplePlan?.removedClips).not.toBe(ripplePlanSource.removedClips);
            expect(desc.inverseAction.payload.ripplePlan?.shiftedClips).not.toBe(ripplePlanSource.shiftedClips);
            expect(desc.inverseAction.payload.midiNotesSnapshot).not.toBe(mockMidiNotes);
            expect(desc.inverseAction.payload.midiCcSnapshot).not.toBe(mockMidiCcs);
            expect(desc.inverseAction.payload.midiPitchBendSnapshot).not.toBe(mockMidiPitchBends);

            mockClip.startBeat = 99;
            rippleRemovedClip.startBeat = 99;
            rippleShift.origStartBeat = 99;
            mockMidiNote.pitch = 72;
            mockMidiCc.value = 127;
            mockMidiPitchBend.value = 1024;

            expect(desc.inverseAction.payload.clipSnapshot.startBeat).toBe(0);
            expect(desc.inverseAction.payload.ripplePlan?.removedClips[0]?.startBeat).toBe(0);
            expect(desc.inverseAction.payload.ripplePlan?.shiftedClips[0]?.origStartBeat).toBe(1);
            expect(desc.inverseAction.payload.midiNotesSnapshot).toEqual([
                { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100 },
            ]);
            expect(desc.inverseAction.payload.midiCcSnapshot).toEqual([
                { id: 'cc1', controller: 1, value: 64, beat: 0.5, channel: 1 },
            ]);
            expect(desc.inverseAction.payload.midiPitchBendSnapshot).toEqual([
                { id: 'pb1', value: 256, beat: 0.75, channel: 1 },
            ]);
        });
    });

    describe('validate', () => {
        function restoreTrackActionFor(
            track: ReturnType<typeof TrackDummy.create>
        ): Extract<AppAction, { type: 'restoreTrack' }> {
            return {
                type: 'restoreTrack',
                payload: {
                    trackId: track.id,
                    trackSnapshot: track,
                    trackName: track.name,
                    trackKind: track.kind,
                    trackGain: track.gain,
                    trackParentId: track.parentId,
                    trackIndex: 0,
                    wasSelected: false,
                    routingPatches: [],
                    automationLaneSnapshots: [],
                    clipSatellites: [],
                    midiNotesByClipId: {},
                    midiCcByClipId: {},
                    midiPitchBendByClipId: {},
                    takeLaneSnapshots: [],
                    sidechainRouteSnapshots: [],
                    ownedModulatorSnapshots: [],
                    incomingModulationMappingSnapshots: [],
                },
            };
        }

        function restoreClipInverseFor(
            clip: ReturnType<typeof ClipDummy.create>,
            trackId: string
        ): Extract<AppAction, { type: 'restoreClip' }> {
            return {
                type: 'restoreClip',
                payload: {
                    clipId: clip.id,
                    trackId,
                    clipSnapshot: clip,
                    clipIndex: 0,
                    clipOrder: [clip.id],
                    ripplePlan: null,
                    midiNotesSnapshot: null,
                    midiCcSnapshot: null,
                    midiPitchBendSnapshot: null,
                    retiredTakeLanes: [],
                    retiredTakeSourceProof: { changeHash: '', memberId: '' },
                },
            };
        }

        it('returns false for a non-Redo [removeClip, removeTrack(owningTrack)] batch at actionIndex 0', () => {
            const clip = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi', startBeat: 0, endBeat: 4 });
            const track = TrackDummy.create({ id: 't1', kind: 'midi', clips: [clip] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

            const removeClipAction: AppAction = { type: 'removeClip', payload: { clipId: 'c1', ripple: false } };
            const removeTrackAction: AppAction = { type: 'removeTrack', payload: { trackId: 't1' } };

            expect(
                handleRemoveClip.validate?.(removeClipAction, {
                    actions: [removeClipAction, removeTrackAction],
                    actionIndex: 0,
                })
            ).toBe(false);
        });

        it('returns false for an out-of-order Redo batch where removeTrack precedes removeClip, while allowing in-order Redo', () => {
            const clip = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi', startBeat: 0, endBeat: 4 });
            const track = TrackDummy.create({ id: 't1', kind: 'midi', clips: [clip] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

            const removeClipAction: AppAction = { type: 'removeClip', payload: { clipId: 'c1', ripple: false } };
            const removeTrackAction: AppAction = { type: 'removeTrack', payload: { trackId: 't1' } };
            const restoreTrackAction = restoreTrackActionFor(track);
            const restoreClipAction = restoreClipInverseFor(clip, 't1');

            undoHistoryStore.set({
                past: [],
                future: [
                    {
                        kind: 'action',
                        id: 'undo-remove-clip',
                        label: 'Remove clip',
                        timestamp: 1,
                        source: 'manual',
                        action: removeClipAction,
                        inverseAction: restoreClipAction,
                        redoAction: removeClipAction,
                    },
                ],
            });

            expect(
                handleRemoveClip.validate?.(removeClipAction, {
                    actions: [removeTrackAction, removeClipAction],
                    actionIndex: 1,
                })
            ).toBe(false);

            expect(
                handleRemoveClip.validate?.(removeClipAction, {
                    actions: [removeTrackAction, restoreTrackAction, removeClipAction],
                    actionIndex: 2,
                })
            ).toBe(false);

            expect(
                handleRemoveClip.validate?.(removeClipAction, {
                    actions: [removeClipAction, removeTrackAction],
                    actionIndex: 0,
                })
            ).toBe(true);
        });

        it('returns false for [restoreTrack, removeClip, removeTrack(restoredTrack)] when the clip is absent from live stores', () => {
            const clip = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi', startBeat: 0, endBeat: 4 });
            const restoredTrack = TrackDummy.create({ id: 't1', kind: 'midi', clips: [clip] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            const restoreTrackAction = restoreTrackActionFor(restoredTrack);
            const removeClipAction: AppAction = { type: 'removeClip', payload: { clipId: 'c1', ripple: false } };
            const removeTrackAction: AppAction = { type: 'removeTrack', payload: { trackId: 't1' } };

            expect(
                handleRemoveClip.validate?.(removeClipAction, {
                    actions: [restoreTrackAction, removeClipAction, removeTrackAction],
                    actionIndex: 1,
                })
            ).toBe(false);
        });
    });

    it('is undoable', () => {
        expect(handleRemoveClip.undoable).toBe(true);
    });
});
