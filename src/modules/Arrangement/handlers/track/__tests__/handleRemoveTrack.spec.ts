import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { decodeTrackSnapshot } from '../../../stores/trackSnapshotDecode';
import { trackStore } from '../../../stores/trackStore';
import { handleRemoveTrack } from '../handleRemoveTrack';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

function hostedDevice() {
    return {
        id: 't1-plugin',
        name: 'Reverb',
        type: 'external-plugin',
        bypassed: false,
        parameterValues: {},
        externalPluginId: 'plugin-abc',
        externalInstanceId: 't1-instance',
    } as const;
}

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
    unloadPluginCarryingLiveState: vi.fn<(instanceId: string) => Promise<void>>(),
    getTrackStoreState: vi.fn(),
    removeTrack: vi.fn(),
    publishTrackRemoved: vi.fn(),
    finalizeRuntimeRemoval: vi.fn(),
    finalizeModulationRemoval: vi.fn(),
    projectTrackToLiveStrip: vi.fn(),
    wireSidechainRoutes: vi.fn(),
    removeTrackModulationReferences: vi.fn(),
    automationStoreValue: { value: null } as any,
    modulationStoreValue: { value: null } as any,
    getAllSidechainRoutes: vi.fn(),
    midiStoreValue: { value: null } as any,
    takeLaneStoreValue: { value: null } as any,
    readClipSatelliteEntry: vi.fn(),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPluginCarryingLiveState: mocks.unloadPluginCarryingLiveState,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

vi.mock('../../../useCases/removeTrack', () => ({
    removeTrack: mocks.removeTrack,
}));
vi.mock('../../../useCases/publishTrackRemoved', () => ({
    publishTrackRemoved: mocks.publishTrackRemoved,
}));
vi.mock('../../../useCases/removeTrackModulationReferences', () => ({
    removeTrackModulationReferences: mocks.removeTrackModulationReferences,
}));
vi.mock('../../../useCases/projectTrackToLiveStrip', () => ({
    projectTrackToLiveStrip: mocks.projectTrackToLiveStrip,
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
    chordTrackStore: { hydrate: vi.fn() },
    grooveTemplateStore: { hydrate: vi.fn(), value: null },
    midiStore: {
        get value() {
            return mocks.midiStoreValue.value;
        },
    },
}));

vi.mock('#/modules/Routing/useCases', () => ({
    getAllSidechainRoutes: mocks.getAllSidechainRoutes,
    wireSidechainRoutes: mocks.wireSidechainRoutes,
    hydrateSidechainRoutes: vi.fn(),
}));

vi.mock('../../../stores/takeLaneStore', () => ({
    takeLaneStore: {
        get value() {
            return mocks.takeLaneStoreValue.value;
        },
    },
}));

vi.mock('../../../stores/clipSatelliteState', () => ({
    readClipSatelliteEntry: mocks.readClipSatelliteEntry,
}));

describe('handleRemoveTrack', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('remove track handler test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap({ removeTrack: handleRemoveTrack });
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        mocks.automationStoreValue.value = null;
        mocks.modulationStoreValue.value = null;
        mocks.midiStoreValue.value = null;
        mocks.takeLaneStoreValue.value = null;
        mocks.getAllSidechainRoutes.mockReturnValue([]);
        mocks.readClipSatelliteEntry.mockImplementation((clipId: string) => ({
            clipId,
            gainEnvelope: null,
            warpState: null,
        }));
        mocks.removeTrack.mockReturnValue({
            removed: true,
            finalizeRuntimeRemoval: mocks.finalizeRuntimeRemoval,
        });
        mocks.removeTrackModulationReferences.mockReturnValue({
            afterCommit: mocks.finalizeModulationRemoval,
            afterAmbiguousCommit: mocks.finalizeModulationRemoval,
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    describe('execute', () => {
        it.each(['afterCommit', 'afterAmbiguousCommit'] as const)(
            'retires strip, modulation, routing and removed-event continuations after root removal, phase=%s',
            async (phase) => {
                mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', devices: [] }] });
                const result = await handleRemoveTrack.execute({ type: 'removeTrack', payload: { trackId: 't1' } });
                if (!result) {
                    throw new Error('Expected removal continuation');
                }
                removeCrdtDoc('root');
                await result[phase]?.();
                expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
                expect(mocks.finalizeModulationRemoval).not.toHaveBeenCalled();
                expect(mocks.projectTrackToLiveStrip).not.toHaveBeenCalled();
                expect(mocks.wireSidechainRoutes).not.toHaveBeenCalled();
                expect(mocks.publishTrackRemoved).not.toHaveBeenCalled();
            }
        );

        // #6557: a peer that restores the track before the release runs keeps its plugins in use. The release
        // is part of the use case's runtime removal, so holding that back holds the plugins back.
        it('unloads the removed track hosted instances through the action', async () => {
            const actual = await vi.importActual<typeof import('../../../useCases/removeTrack')>(
                '../../../useCases/removeTrack'
            );
            injectDependencies(actual.removeTrack, { eventBus: { emit: vi.fn() } });
            fillAudioEngineToken();
            mocks.removeTrack.mockImplementation(actual.removeTrack);
            mocks.unloadPluginCarryingLiveState.mockResolvedValue(undefined);
            const track = TrackDummy.create({ id: 't1', devices: [hostedDevice()] });
            trackStore.set({ tracks: [track], selectedTrackId: null, ghostClips: [] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });

            const result = await handleRemoveTrack.execute({ type: 'removeTrack', payload: { trackId: 't1' } });
            await result?.afterCommit?.();

            expect(mocks.unloadPluginCarryingLiveState.mock.calls).toEqual([['t1-instance']]);
        });

        it('holds the runtime removal back when committed truth holds the track again before afterCommit', async () => {
            const track = TrackDummy.create({ id: 't1', devices: [hostedDevice()] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });
            const result = await handleRemoveTrack.execute({ type: 'removeTrack', payload: { trackId: 't1' } });
            mutateCrdtDoc<{ tracks: unknown }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks = { tracks: [track], selectedTrackId: null };
                },
            });

            await result?.afterCommit?.();

            expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
            expect(mocks.publishTrackRemoved).not.toHaveBeenCalled();
        });

        it('holds the runtime removal back when an ambiguous commit leaves the track in committed truth only', async () => {
            const track = TrackDummy.create({ id: 't1', devices: [hostedDevice()] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });
            const result = await handleRemoveTrack.execute({ type: 'removeTrack', payload: { trackId: 't1' } });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });
            mutateCrdtDoc<{ tracks: unknown }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks = { tracks: [track], selectedTrackId: null };
                },
            });

            await result?.afterAmbiguousCommit?.();

            expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
            expect(mocks.publishTrackRemoved).not.toHaveBeenCalled();
        });

        it('returns no-write for an absent track when executed without a replay context', async () => {
            const actual = await vi.importActual<typeof import('../../../useCases/removeTrack')>(
                '../../../useCases/removeTrack'
            );
            injectDependencies(actual.removeTrack, { eventBus: { emit: vi.fn() } });
            fillAudioEngineToken();
            mocks.removeTrack.mockImplementation(actual.removeTrack);
            mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });

            const result = await handleRemoveTrack.execute({ type: 'removeTrack', payload: { trackId: 't1' } });

            expect(result).toEqual({ status: 'no-write' });
        });

        it('rejects an alternative-content guard mismatch before project or runtime removal', async () => {
            const alternativeClip = ClipDummy.create({ id: 'c-hidden', trackId: 't1' });
            const track = TrackDummy.create({
                id: 't1',
                alternatives: [{ id: 'alt-hidden', name: 'Hidden', clips: [alternativeClip] }],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });

            const result = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1', expectedAlternativeClipIds: [] },
            });

            expect(result).toEqual({ status: 'conflict' });
            expect(mocks.removeTrack).not.toHaveBeenCalled();
            expect(mocks.removeTrackModulationReferences).not.toHaveBeenCalled();
            expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
        });

        it('reads the active alternative from the track clips when matching the alternative-content guard', async () => {
            const deletedClip = ClipDummy.create({ id: 'c-deleted', trackId: 't1' });
            const track = TrackDummy.create({
                id: 't1',
                clips: [],
                activeAlternativeId: 'alt-active',
                alternatives: [{ id: 'alt-active', name: 'Active', clips: [deletedClip] }],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });

            const stale = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1', expectedAlternativeClipIds: ['c-deleted'] },
            });
            expect(stale).toEqual({ status: 'conflict' });
            expect(mocks.removeTrack).not.toHaveBeenCalled();

            const current = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1', expectedAlternativeClipIds: [] },
            });
            expect(current).not.toEqual({ status: 'conflict' });
            expect(mocks.removeTrack).toHaveBeenCalledTimes(1);
        });

        it('rejects a VCA membership guard mismatch before project or runtime removal', async () => {
            const track = TrackDummy.create({ id: 't1', vcaGroupId: 'vca-linked' });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });

            const trackGuardResult = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1', expectedVcaGroupId: null },
            });

            expect(trackGuardResult).toEqual({ status: 'conflict' });
            expect(mocks.removeTrack).not.toHaveBeenCalled();
            expect(mocks.removeTrackModulationReferences).not.toHaveBeenCalled();
            expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
        });

        it('refuses to remove the master track at validation and execution', async () => {
            const master = TrackDummy.create({ id: 'master', kind: 'master' });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [master], selectedTrackId: 'master' });
            const action = { type: 'removeTrack', payload: { trackId: 'master' } } as const;

            expect(handleRemoveTrack.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
            expect(await handleRemoveTrack.execute(action)).toEqual({ status: 'conflict' });
            expect(mocks.removeTrack).not.toHaveBeenCalled();
            expect(mocks.removeTrackModulationReferences).not.toHaveBeenCalled();
        });

        it('removes the track and publishes only after commit', async () => {
            const result = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            expect(mocks.removeTrack).toHaveBeenCalledWith('t1', {
                deferRuntimeEffects: true,
                suppressRemovedEvent: true,
            });
            expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
            expect(mocks.finalizeModulationRemoval).not.toHaveBeenCalled();
            expect(mocks.publishTrackRemoved).not.toHaveBeenCalled();
            expect(mocks.removeTrackModulationReferences).toHaveBeenCalledWith({
                trackId: 't1',
                deferRuntimeEffects: true,
            });

            await result?.afterCommit?.();

            expect(mocks.finalizeRuntimeRemoval).toHaveBeenCalledOnce();
            expect(mocks.finalizeModulationRemoval).toHaveBeenCalledOnce();
            expect(mocks.publishTrackRemoved).toHaveBeenCalledWith({ trackId: 't1' });
        });

        it('attempts every required post-commit effect when one fails', async () => {
            const failure = new Error('strip cleanup failed');
            mocks.finalizeRuntimeRemoval.mockImplementationOnce(() => {
                throw failure;
            });
            const result = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            await expect(result?.afterCommit?.()).rejects.toBe(failure);

            expect(mocks.finalizeModulationRemoval).toHaveBeenCalledOnce();
            expect(mocks.publishTrackRemoved).toHaveBeenCalledWith({ trackId: 't1' });
        });

        // #6557: an ambiguous commit finalizes the runtime removal, which releases the plugins, only of a
        // track committed truth no longer holds.
        it.each([
            { committed: 'absent', committedTracks: [], finalizeCalls: 1 },
            { committed: 'present', committedTracks: ['t1'], finalizeCalls: 0 },
        ])('finalizes the runtime removal after an ambiguous commit only when the track is $committed', async (row) => {
            const track = TrackDummy.create({ id: 't1', devices: [hostedDevice()] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });
            const result = await handleRemoveTrack.execute({ type: 'removeTrack', payload: { trackId: 't1' } });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: row.committedTracks.map(() => track),
                selectedTrackId: null,
            });

            await result?.afterAmbiguousCommit?.();

            expect(mocks.finalizeRuntimeRemoval).toHaveBeenCalledTimes(row.finalizeCalls);
        });

        it('rebuilds a track that remains in durable truth after an ambiguous commit', async () => {
            const track = TrackDummy.create({ id: 't1' });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });
            const result = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            await result?.afterAmbiguousCommit?.();

            expect(mocks.projectTrackToLiveStrip).toHaveBeenCalledWith({
                trackId: 't1',
                activateDormantExternalPlugins: true,
            });
            expect(mocks.finalizeRuntimeRemoval).not.toHaveBeenCalled();
            expect(mocks.publishTrackRemoved).not.toHaveBeenCalled();
            expect(mocks.wireSidechainRoutes).toHaveBeenCalledOnce();
        });

        it('declares manual repair when both post-commit attempts cannot prove exact recovery', async () => {
            const result = await handleRemoveTrack.execute({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            expect(result).toMatchObject({
                status: 'written',
                postCommitEffect: { kind: 'external-effect', remediation: 'manual-repair' },
            });
        });

        it('commits track removal once and preserves a manual-repair pending effect when both deferred attempts fail', async () => {
            const document: Record<string, unknown> = {};
            let projectCommitCount = 0;
            const track = TrackDummy.create({ id: 't1' });
            const failure = new Error('runtime removal unavailable');
            const onProjectCommitPrepared = vi.fn();
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort({
                getDoc: () => document,
                getSemanticMessage: () => undefined,
                hasDoc: () => true,
                mutateDoc: ({ changeFn }) => {
                    changeFn(document);
                    projectCommitCount += 1;
                },
            });
            trackStore.set({ tracks: [track], selectedTrackId: 't1', ghostClips: [] });
            flushAutomergeStorageWrites();
            projectCommitCount = 0;
            mocks.getTrackStoreState.mockImplementation(() => trackStore.value);
            mocks.removeTrack.mockImplementation((trackId: string) => {
                const state = trackStore.value;
                if (!state) {
                    return { removed: false };
                }
                trackStore.set({
                    ...state,
                    tracks: state.tracks.filter((candidate) => candidate.id !== trackId),
                    selectedTrackId: null,
                });
                return { removed: true, finalizeRuntimeRemoval: mocks.finalizeRuntimeRemoval };
            });
            mocks.finalizeRuntimeRemoval.mockRejectedValue(failure);

            const result = await executeAppActionBatch([{ type: 'removeTrack', payload: { trackId: 't1' } }], {
                onProjectCommitPrepared,
            });

            expect(trackStore.value?.tracks).toEqual([]);
            expect(document).toMatchObject({ tracks: { tracks: [] } });
            expect(projectCommitCount).toBe(1);
            expect(mocks.removeTrack).toHaveBeenCalledOnce();
            expect(mocks.finalizeRuntimeRemoval).toHaveBeenCalledTimes(2);
            expect(result).toMatchObject({
                status: 'committed-with-warning',
                warningDetails: [
                    {
                        kind: 'external-effect',
                        pendingEffect: { kind: 'external-effect', remediation: 'manual-repair', state: 'pending' },
                    },
                ],
            });
            expect(onProjectCommitPrepared).toHaveBeenCalledWith(
                expect.objectContaining({
                    pendingEffects: [
                        expect.objectContaining({
                            kind: 'external-effect',
                            remediation: 'manual-repair',
                            state: 'pending',
                        }),
                    ],
                })
            );
        });
    });

    describe('describe', () => {
        it('returns simple label if track is not found', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

            const desc = handleRemoveTrack.describe({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            expect(desc.label).toBe('Remove track');
            expect('inverseAction' in desc).toBe(false);
        });

        it('returns inverse action with full snapshot state', () => {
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

            const desc = handleRemoveTrack.describe({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            expect(desc.label).toBe('Remove track "Vocals"');
            expect(desc.inverseAction).toBeDefined();

            const inverseAction = desc.inverseAction;
            if (!inverseAction || inverseAction.type !== 'restoreTrack') {
                throw new Error('expected a restoreTrack inverse action');
            }

            const payload = inverseAction.payload;
            expect(payload.trackId).toBe('t1');
            expect(payload.trackSnapshot).toEqual(track);
            expect(payload.trackName).toBe(track.name);
            expect(payload.trackKind).toBe(track.kind);
            expect(payload.trackGain).toBe(track.gain);
            expect(payload.trackParentId).toBe(track.parentId);
            expect(payload.trackIndex).toBe(0);
            expect(payload.wasSelected).toBe(true);
            expect(payload.routingPatches).toEqual([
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
            expect(payload.automationLaneSnapshots).toEqual([removedAutomationLane]);
            expect(payload.takeLaneSnapshots).toEqual([removedTakeLane]);

            // c2 sits only in the active alternative's stored copy, which is stale:
            // the track holds its own clips and the inactive alternative's.
            expect(payload.midiNotesByClipId).toEqual({
                c1: [noteC1],
                c3: [noteC3],
            });
            expect(payload.midiCcByClipId).toEqual({
                c1: [ccC1],
                c3: [ccC3],
            });
            expect(payload.midiPitchBendByClipId).toEqual({
                c1: [pitchBendC1],
                c3: [pitchBendC3],
            });
            expect(payload.sidechainRouteSnapshots).toEqual([removedSidechainRoute]);
            expect(payload.ownedModulatorSnapshots).toEqual([ownedModulator]);
            expect(payload.incomingModulationMappingSnapshots).toEqual([
                {
                    modulatorId: 'mod-survivor',
                    mapping: incomingMapping,
                    targetOrder: [
                        { targetTrackId: 't1', targetDeviceId: 'device-1', targetParamId: 'cutoff' },
                        { targetTrackId: 't3', targetDeviceId: 'device-1', targetParamId: 'gain' },
                    ],
                },
            ]);
            expect(payload.listOrder).toEqual({
                trackIds: [track.id, routedSurvivor.id],
                automationLaneIds: [removedAutomationLane.id, unrelatedAutomationLane.id],
                takeLaneIds: ['take1', 'take2'],
                sidechainRouteIds: ['sidechain-removed', 'sidechain-unrelated'],
                modulatorIds: ['mod-owned', 'mod-survivor'],
            });
        });

        it('captures the gain envelope and warp state of every clip on the removed track (regression #2108)', () => {
            const clipWithSatellites = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi' });
            const clipWithoutSatellites = ClipDummy.create({ id: 'c2', trackId: 't1', type: 'midi' });
            const track = TrackDummy.create({
                id: 't1',
                name: 'Vocals',
                kind: 'midi',
                clips: [clipWithSatellites, clipWithoutSatellites],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });
            const gainEnvelope = { clipId: 'c1', points: [{ id: 'p1', beatOffset: 0, gainDb: -6 }], enabled: true };
            mocks.readClipSatelliteEntry.mockImplementation((clipId: string) =>
                clipId === 'c1'
                    ? { clipId, gainEnvelope, warpState: null }
                    : { clipId, gainEnvelope: null, warpState: null }
            );

            const desc = handleRemoveTrack.describe({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            const inverseAction = desc.inverseAction;
            if (!inverseAction || inverseAction.type !== 'restoreTrack') {
                throw new Error('expected a restoreTrack inverse action');
            }
            // Only the clip that actually carries a satellite is captured — a
            // bare clip does not bloat the inverse-action payload.
            expect(inverseAction.payload.clipSatellites).toEqual([{ clipId: 'c1', gainEnvelope, warpState: null }]);
        });

        it('omits clip ids that have no midi data and skips automation when the store is empty', () => {
            // Track has two midi clips: c1 carries notes+cc+pitch-bend; c2 has none.
            const clipC1 = ClipDummy.create({ id: 'c1', trackId: 't1', type: 'midi' });
            const clipC2 = ClipDummy.create({ id: 'c2', trackId: 't1', type: 'midi' });
            const track = TrackDummy.create({ id: 't1', name: 'Vocals', kind: 'midi', clips: [clipC1, clipC2] });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [track] });

            // automationStore is null -> the `?: []` fallback arm fires (no lanes captured).
            mocks.automationStoreValue.value = null;

            const noteC1 = createMidiNote('note-c1', 60);
            const ccC1 = createMidiControlChange('cc-c1', 10);
            const pitchBendC1 = createMidiPitchBend('pitch-bend-c1', 0);
            mocks.midiStoreValue.value = {
                // Only c1 has entries; c2 is absent for every kind -> skipped branches fire.
                notesByClipId: { c1: [noteC1] },
                ccByClipId: { c1: [ccC1] },
                pitchBendByClipId: { c1: [pitchBendC1] },
            };

            const desc = handleRemoveTrack.describe({
                type: 'removeTrack',
                payload: { trackId: 't1' },
            });

            const inverseAction = desc.inverseAction;
            if (!inverseAction || inverseAction.type !== 'restoreTrack') {
                throw new Error('expected a restoreTrack inverse action');
            }
            const payload = inverseAction.payload;
            // c1 captured, c2 omitted entirely (no entries of any kind).
            expect(payload.midiNotesByClipId).toEqual({ c1: [noteC1] });
            expect(payload.midiCcByClipId).toEqual({ c1: [ccC1] });
            expect(payload.midiPitchBendByClipId).toEqual({ c1: [pitchBendC1] });
            // Automation store was null -> empty snapshot.
            expect(payload.automationLaneSnapshots).toEqual([]);
        });

        it('projects prior batch setClipGain, setSend, and routingPatches onto the restoreTrack inverse snapshot', () => {
            const clip = ClipDummy.create({ id: 'c1', trackId: 't1', gain: 1 });
            const bus = TrackDummy.create({ id: 'bus-1', name: 'Verb', kind: 'bus', outputId: 'master' });
            const source = TrackDummy.create({
                id: 't1',
                name: 'Vocals',
                kind: 'audio',
                clips: [clip],
                sends: [{ busId: 'bus-1', level: 0.7, preFader: true }],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [source, bus], selectedTrackId: null });

            const setClipGainAction = {
                type: 'setClipGain' as const,
                payload: { clipId: 'c1', gain: 0.4 },
            };
            const removeSource = { type: 'removeTrack' as const, payload: { trackId: 't1' } };
            const sourceDesc = handleRemoveTrack.describe(removeSource, {
                actions: [setClipGainAction, removeSource],
                actionIndex: 1,
            });
            if (sourceDesc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse');
            }
            expect(decodeTrackSnapshot(sourceDesc.inverseAction.payload.trackSnapshot)?.clips[0]?.gain).toBe(0.4);

            const setSendAction = {
                type: 'setSend' as const,
                payload: { trackId: 't1', busId: 'bus-1', level: 0.25 },
            };
            const removeBus = { type: 'removeTrack' as const, payload: { trackId: 'bus-1' } };
            const busDesc = handleRemoveTrack.describe(removeBus, {
                actions: [setSendAction, removeBus],
                actionIndex: 1,
            });
            if (busDesc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse for bus');
            }
            expect(busDesc.inverseAction.payload.routingPatches).toEqual([
                {
                    trackId: 't1',
                    expected: { outputId: 'master', sends: [], midiOutputTrackId: null },
                    replacement: {
                        outputId: 'master',
                        sends: [{ busId: 'bus-1', level: 0.25, preFader: true }],
                        midiOutputTrackId: null,
                    },
                },
            ]);
        });

        it('synthesizes a planned restoreTrack inverse when the target track is created earlier in the batch', () => {
            mocks.getTrackStoreState.mockReturnValue({ tracks: [], selectedTrackId: null });
            const addBus = { type: 'createBus' as const, payload: { busId: 'bus-new', name: 'New Bus' } };
            const removeBus = { type: 'removeTrack' as const, payload: { trackId: 'bus-new' } };

            const desc = handleRemoveTrack.describe(removeBus, {
                actions: [addBus, removeBus],
                actionIndex: 1,
            });

            expect(desc.label).toBe('Remove track "New Bus"');
            expect(desc.inverseAction).toMatchObject({
                type: 'restoreTrack',
                payload: {
                    trackId: 'bus-new',
                    trackName: 'New Bus',
                    trackKind: 'bus',
                },
            });
        });

        it('preserves earliest unedited outputId and all removed-bus sends across chained bus removals in describe', () => {
            mocks.takeLaneStoreValue.value = { lanes: [] };
            const bus1 = TrackDummy.create({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' });
            const bus2 = TrackDummy.create({ id: 'bus-2', name: 'Bus 2', kind: 'bus', outputId: 'bus-1' });
            const t1 = TrackDummy.create({
                id: 't1',
                name: 'Track 1',
                kind: 'audio',
                outputId: 'bus-2',
                sends: [
                    { busId: 'bus-2', level: 0.4, preFader: false },
                    { busId: 'bus-1', level: 0.6, preFader: true },
                ],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [t1, bus2, bus1], selectedTrackId: null });

            const removeBus2 = { type: 'removeTrack' as const, payload: { trackId: 'bus-2' } };
            const removeBus1 = { type: 'removeTrack' as const, payload: { trackId: 'bus-1' } };
            const removeT1 = { type: 'removeTrack' as const, payload: { trackId: 't1' } };

            const desc = handleRemoveTrack.describe(removeT1, {
                actions: [removeBus2, removeBus1, removeT1],
                actionIndex: 2,
            });
            if (desc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse');
            }
            expect(desc.inverseAction.payload.trackSnapshot).toMatchObject({
                outputId: 'bus-2',
                sends: [
                    { busId: 'bus-2', level: 0.4, preFader: false },
                    { busId: 'bus-1', level: 0.6, preFader: true },
                ],
            });
        });

        it('does not overwrite an intervening routing edit between removeTrack(bus) and removeTrack(dependent) in describe', () => {
            mocks.takeLaneStoreValue.value = { lanes: [] };
            const bus1 = TrackDummy.create({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' });
            const t1 = TrackDummy.create({
                id: 't1',
                name: 'Track 1',
                kind: 'audio',
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [t1, bus1], selectedTrackId: null });

            const removeBus1 = { type: 'removeTrack' as const, payload: { trackId: 'bus-1' } };
            const setOutput = { type: 'setTrackOutput' as const, payload: { trackId: 't1', outputId: 'hw_out' } };
            const removeT1 = { type: 'removeTrack' as const, payload: { trackId: 't1' } };

            const desc = handleRemoveTrack.describe(removeT1, {
                actions: [removeBus1, setOutput, removeT1],
                actionIndex: 2,
            });
            if (desc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse');
            }
            expect(desc.inverseAction.payload.trackSnapshot).toMatchObject({
                outputId: 'hw_out',
                sends: [],
            });
        });

        it('preserves a removed MIDI destination across a batch in describe', () => {
            mocks.takeLaneStoreValue.value = { lanes: [] };
            const destination = TrackDummy.create({ id: 'destination', name: 'Destination', kind: 'midi' });
            const source = TrackDummy.create({
                id: 'source',
                name: 'Source',
                kind: 'midi',
                midiOutputTrackId: destination.id,
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [source, destination], selectedTrackId: null });

            const removeDestination = {
                type: 'removeTrack' as const,
                payload: { trackId: destination.id },
            };
            const removeSource = { type: 'removeTrack' as const, payload: { trackId: source.id } };
            const desc = handleRemoveTrack.describe(removeSource, {
                actions: [removeDestination, removeSource],
                actionIndex: 1,
            });
            if (desc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse');
            }

            expect(desc.inverseAction.payload.trackSnapshot).toMatchObject({
                midiOutputTrackId: destination.id,
            });
        });

        it('does not overwrite an intervening MIDI output edit between removals in describe', () => {
            mocks.takeLaneStoreValue.value = { lanes: [] };
            const destination = TrackDummy.create({ id: 'destination', name: 'Destination', kind: 'midi' });
            const newDestination = TrackDummy.create({
                id: 'new-destination',
                name: 'New Destination',
                kind: 'midi',
            });
            const source = TrackDummy.create({
                id: 'source',
                name: 'Source',
                kind: 'midi',
                midiOutputTrackId: destination.id,
            });
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [source, destination, newDestination],
                selectedTrackId: null,
            });

            const removeDestination = {
                type: 'removeTrack' as const,
                payload: { trackId: destination.id },
            };
            const setNewDestination = {
                type: 'setMidiOutput' as const,
                payload: { trackId: source.id, destinationTrackId: newDestination.id },
            };
            const removeSource = { type: 'removeTrack' as const, payload: { trackId: source.id } };
            const desc = handleRemoveTrack.describe(removeSource, {
                actions: [removeDestination, setNewDestination, removeSource],
                actionIndex: 2,
            });
            if (desc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse');
            }

            expect(desc.inverseAction.payload.trackSnapshot).toMatchObject({
                midiOutputTrackId: newDestination.id,
            });
        });

        it('preserves removed-bus outputId in describe when an intervening setTrackOutput to master is a no-op', () => {
            mocks.takeLaneStoreValue.value = { lanes: [] };
            const bus1 = TrackDummy.create({ id: 'bus-1', name: 'Bus 1', kind: 'bus', outputId: 'master' });
            const t1 = TrackDummy.create({
                id: 't1',
                name: 'Track 1',
                kind: 'audio',
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            });
            mocks.getTrackStoreState.mockReturnValue({ tracks: [t1, bus1], selectedTrackId: null });

            const removeBus1 = { type: 'removeTrack' as const, payload: { trackId: 'bus-1' } };
            const noopSetOutput = { type: 'setTrackOutput' as const, payload: { trackId: 't1', outputId: 'master' } };
            const removeT1 = { type: 'removeTrack' as const, payload: { trackId: 't1' } };

            const desc = handleRemoveTrack.describe(removeT1, {
                actions: [removeBus1, noopSetOutput, removeT1],
                actionIndex: 2,
            });
            if (desc.inverseAction?.type !== 'restoreTrack') {
                throw new Error('Expected restoreTrack inverse');
            }
            expect(desc.inverseAction.payload.trackSnapshot).toMatchObject({
                outputId: 'bus-1',
                sends: [{ busId: 'bus-1', level: 0.5, preFader: true }],
            });
        });
    });

    it('is undoable', () => {
        expect(handleRemoveTrack.undoable).toBe(true);
    });

    it('validates expectedClipIds against planned track state after a prior removeClip in the batch', () => {
        const clip1 = ClipDummy.create({ id: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 });
        const clip2 = ClipDummy.create({ id: 'c2', trackId: 't1', startBeat: 4, endBeat: 8 });
        const track = TrackDummy.create({ id: 't1', name: 'Audio 1', kind: 'audio', clips: [clip1, clip2] });
        mocks.getTrackStoreState.mockReturnValue({ tracks: [track], selectedTrackId: null });

        const removeClip = { type: 'removeClip' as const, payload: { clipId: 'c1', ripple: false } };
        const removeWithPlannedClips = {
            type: 'removeTrack' as const,
            payload: { trackId: 't1', expectedClipIds: ['c2'] },
        };
        const removeWithStaleClips = {
            type: 'removeTrack' as const,
            payload: { trackId: 't1', expectedClipIds: ['c1', 'c2'] },
        };

        expect(
            handleRemoveTrack.validate?.(removeWithPlannedClips, {
                actions: [removeClip, removeWithPlannedClips],
                actionIndex: 1,
            })
        ).toBe(true);
        expect(
            handleRemoveTrack.validate?.(removeWithStaleClips, {
                actions: [removeClip, removeWithStaleClips],
                actionIndex: 1,
            })
        ).toBe(false);
    });
});
