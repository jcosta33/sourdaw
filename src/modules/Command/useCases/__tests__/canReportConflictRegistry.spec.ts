import { change, from, getObjectId, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { type DeviceStateChunkSnapshot } from '#/modules/Arrangement/events';
import {
    defaultTrackState,
    gainEnvelopeStore,
    markerStore,
    resolveEligibleDeviceWriteTarget,
    takeLaneStore,
    trackStore,
    warpStateStore,
    type Track,
} from '#/modules/Arrangement/stores';
import {
    addClip,
    clampDeviceParameterValue,
    createTrack,
    getAllTracks,
    getPlannedDevicePatchState,
    getPluginById,
    persistDevicePatch,
    setTimeOperationDependencies,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { updateDeviceParam, updateDevicePatch } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    resetCrdtProjectAuthority,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { elasticAudioStore } from '#/modules/ElasticAudio/stores';
import { fermenterStore } from '#/modules/Fermenter/stores';
import { hydrateFermenterFromProject, setFermenterDependencies } from '#/modules/Fermenter/useCases';
import { captureRectifierHeavyPreset } from '#/modules/Grinder/useCases';
import { chordTrackStore, midiStore } from '#/modules/MIDI/stores';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { getToasterPresetDeviceState } from '#/modules/Toaster/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import {
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';
import { type AppAction } from '#/utils/handlerContract';

import { clearHandlerRegistry, getHandlerMap, registerHandlerMap } from '../../stores/handlerRegistry';
import { undoStore } from '../../stores/undoStore';
import { clearUndoHistory } from '../clearUndoHistory';
import { executeAppAction } from '../executeAppAction';
import { getAppActionPreviewExecution } from '../getAppActionPreviewExecution';
import { getCommandHandler } from '../getCommandHandler';
import { materializeCommandHandlerArguments } from '../materializeCommandHandlerArguments';

import { AI_AND_VERSIONING_CONFLICT_FIXTURES } from './aiAndVersioningConflictFixtures';
import { ALTERNATIVE_PATTERN_STRETCH_RECORDING_CONFLICT_FIXTURES } from './alternativePatternStretchRecordingConflictFixtures';
import { AUTOMATION_CONFLICT_FIXTURES } from './automationConflictFixtures';
import { BATCH_FEATURE_CONFLICT_FIXTURES } from './batchFeatureConflictFixtures';
import { CLIP_LIFECYCLE_CONFLICT_FIXTURES } from './clipLifecycleConflictFixtures';
import { CLIP_PROCESSING_CONFLICT_FIXTURES } from './clipProcessingConflictFixtures';
import { DEVICE_PRESET_TEMPLATE_CONFLICT_FIXTURES } from './devicePresetTemplateConflictFixtures';
import { MARKER_SCRATCH_PAD_CONFLICT_FIXTURES } from './markerScratchPadConflictFixtures';
import { MIDI_CONFLICT_FIXTURES } from './midiConflictFixtures';
import { SLICE_1_CONFLICT_FIXTURES } from './slice1ConflictFixtures';
import { TRACK_LIFECYCLE_ROUTING_CONFLICT_FIXTURES } from './trackLifecycleRoutingConflictFixtures';
import { TRACK_STATE_FREEZE_CONFLICT_FIXTURES } from './trackStateFreezeConflictFixtures';
import { TRANSPORT_CONFLICT_FIXTURES } from './transportConflictFixtures';

// #2881 — undo step-over advances onto a unit only when every member's inverse
// resolves to a handler flagged `canReportConflict`. The flag is a declared
// capability, so it owes proof. This spec seeds the FULL production handler set
// — every map bootstrap registers, so a flag added anywhere in the product is
// visible to the enumeration, not only in the modules a partial seeding names —
// and then demands two things. First, the flagged set is exactly the action
// types the fixtures below cover: the expectation is derived from the fixture
// array, so a flag without a diverged fixture is unrepresentable and reds. A
// handler routed through `toHandlerExecutionResult` (`no-write | written`) can
// never refuse and must never carry the flag. A union action advertises safe
// stepping only when every route it owns can refuse on divergence. Second, each
// fixture's `execute`
// genuinely refuses — returns `{ status: 'conflict' }` — against the diverged
// live state it constructs. Mechanical adoption over the remaining
// conflict-capable handlers is owned by a follow-up issue; extending the set
// means extending the fixtures, not weakening them.

/** One refusal proof: the action whose `expected*` guard diverges from the
 *  seeded live state. `title` names the row; `actionType` is the handler whose
 *  flag this row proves — several rows may prove one handler (per-field
 *  guards). `reason` is the refusal a handler that explains its conflict
 *  must give. */
type DivergedFixture = {
    readonly title: string;
    readonly actionType: string;
    readonly divergedAction?: AppAction;
    readonly createDivergedAction?: () => AppAction | Promise<AppAction>;
    readonly reason?: string;
    readonly reported?: true;
    readonly verifyRefusalNonEffects?: () => void;
    readonly cleanup?: () => void;
};

type TempoMapRoot = {
    tempoMap: {
        changes: Array<{ id: string; beat: number; tempo: number; curve: 'instant' | 'linear' }>;
    };
};

type TempoMapConflictActionType = 'editTempoMap' | 'restoreTempoMapEdit';

function createDivergedTempoMapAction(actionType: TempoMapConflictActionType): AppAction {
    // Drain the Yeast fixture before disabling its test storage port; the tempo-map
    // conflict below owns a real root CRDT document and the production handler.
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    setTrackStoreState({ ...defaultTrackState, tracks: [] });
    takeLaneStore.set({ lanes: [] });

    const original = { id: 'tempo-live', beat: 0, tempo: 120, curve: 'instant' as const };
    transportStore.set({ ...defaultTransportState, tempo: 120 });
    tempoMapStore.set({ changes: [original] });
    const writeDocumentTempo = (tempo: number): void => {
        mutateCrdtDoc<TempoMapRoot>({
            id: 'root',
            changeFn: (document) => {
                document.tempoMap = { changes: [{ ...original, tempo }] };
            },
        });
    };
    writeDocumentTempo(original.tempo);

    const editAction = {
        type: 'editTempoMap',
        payload: { edit: { type: 'update', id: original.id, tempo: 140 } },
    } satisfies AppAction;
    const editHandler = getCommandHandler(editAction);
    if (!editHandler?.materializeCommandArguments) {
        throw new Error('Expected the production tempo-map admission materializer');
    }
    const admittedEdit = materializeCommandHandlerArguments(editAction, editHandler);
    if (admittedEdit.type !== 'editTempoMap') {
        throw new Error('Expected the admitted tempo-map edit');
    }

    let action: AppAction = admittedEdit;
    if (actionType === 'restoreTempoMapEdit') {
        const inverseAction = editHandler.describe(admittedEdit).inverseAction;
        if (!inverseAction || inverseAction.type !== 'restoreTempoMapEdit') {
            throw new Error('Expected the captured tempo-map restore action');
        }
        action = inverseAction;
        tempoMapStore.set({ changes: [{ ...original, tempo: 140 }] });
    }

    const handler = getCommandHandler(action);
    if (!handler?.validate?.(action, { actions: [action], actionIndex: 0 })) {
        throw new Error(`Expected ${actionType} to validate before the peer row changes`);
    }

    // The admitted edit expects the original row for apply; its generated inverse
    // expects the edited row for restore. Both now meet the same actual peer row.
    writeDocumentTempo(130);
    return action;
}

let midiPreviousLanes: typeof takeLaneStore.value = null;

function createDivergedMidiRowAction(kind: 'base' | 'take'): AppAction {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    const original = { id: 'midi-row', pitch: 60, startBeat: 1, duration: 1, velocity: 90 };
    const changed = { ...original, pitch: 70 };
    const replacement = { ...original, pitch: 61 };
    let action: AppAction;
    if (kind === 'base') {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 'midi-track', name: 'MIDI', kind: 'midi' })],
        });
        if (
            !addClip({ id: 'midi-clip', trackId: 'midi-track', startBeat: 0, endBeat: 4, name: 'MIDI', type: 'midi' })
        ) {
            throw new Error('Expected writable MIDI clip');
        }
        midiStore.set({ notesByClipId: { 'midi-clip': [original] }, ccByClipId: {}, pitchBendByClipId: {} });
        action = {
            type: 'replaceOriginalMidiBaseRow',
            payload: {
                clipId: 'midi-clip',
                rowId: original.id,
                expected: original,
                replacement,
                expectedSlotPresent: true,
                replacementSlotPresent: true,
            },
        };
    } else {
        midiPreviousLanes = structuredClone(takeLaneStore.value);
        takeLaneStore.set({
            lanes: [
                {
                    id: 'midi-lane',
                    trackId: 'midi-track',
                    activeCompRegions: [],
                    takes: [
                        {
                            id: 'midi-take',
                            clipId: 'midi-clip',
                            name: 'MIDI',
                            startBeat: 0,
                            endBeat: 4,
                            selected: true,
                            midiSource: {
                                sourceClipId: 'midi-clip',
                                sourceEntryBeat: 0,
                                sourceEndBeat: 4,
                                phaseHeadBeat: 0,
                                passLengthBeats: 4,
                                rows: {
                                    notes: { present: true, value: [original] },
                                    controlChanges: { present: false, value: [] },
                                    pitchBends: { present: false, value: [] },
                                },
                            },
                        },
                    ],
                },
            ],
        });
        action = {
            type: 'replaceOriginalMidiTakeRow',
            payload: {
                laneId: 'midi-lane',
                takeId: 'midi-take',
                sourceClipId: 'midi-clip',
                rowId: original.id,
                rowKind: 'note',
                copyScope: 'capture',
                expected: original,
                replacement,
                expectedSlotPresent: true,
                replacementSlotPresent: true,
            },
        };
    }
    const handler = getCommandHandler(action);
    if (handler) {
        action = materializeCommandHandlerArguments(action, handler);
    }
    if (!handler?.validate?.(action, { actions: [action], actionIndex: 0 })) {
        throw new Error('Expected MIDI row action to validate before peer edit');
    }
    if (kind === 'base') {
        midiStore.set({ notesByClipId: { 'midi-clip': [changed] }, ccByClipId: {}, pitchBendByClipId: {} });
    } else {
        const state = takeLaneStore.value;
        if (!state) {
            throw new Error('Expected MIDI take lane');
        }
        takeLaneStore.set({
            lanes: state.lanes.map((lane) => ({
                ...lane,
                takes: lane.takes.map((take) => {
                    if (!take.midiSource) {
                        return take;
                    }
                    return {
                        ...take,
                        midiSource: {
                            ...take.midiSource,
                            rows: { ...take.midiSource.rows, notes: { present: true, value: [changed] } },
                        },
                    };
                }),
            })),
        });
    }
    return action;
}

type AudioSourceConflictActionType =
    'trimClipStart' | 'restoreAudioClipStartTrim' | 'slipClipContent' | 'restoreAudioClipSlip';

function createElasticMarkerConflictFixture(
    actionType: 'elasticAddMarker' | 'elasticRemoveMarker' | 'elasticToggleMarkerLock'
): DivergedFixture {
    let previousEditor: typeof elasticAudioStore.value = null;
    let previousWarpStates: typeof warpStateStore.value = null;
    let expectedWarpStates: typeof warpStateStore.value = null;
    return {
        title:
            actionType === 'elasticAddMarker'
                ? 'elasticAddMarker refuses an explicitly missing clip'
                : `${actionType} refuses a MIDI editor target with a stored marker`,
        actionType,
        reason: 'Warp state requires an existing audio clip.',
        createDivergedAction: () => {
            previousEditor = structuredClone(elasticAudioStore.value);
            previousWarpStates = structuredClone(warpStateStore.value);
            if (!previousEditor || !previousWarpStates) {
                throw new Error('Expected initialized editor and warp stores');
            }
            if (actionType === 'elasticAddMarker') {
                expect(warpStateStore.value?.states['clip-missing']).toBeUndefined();
                expectedWarpStates = structuredClone(warpStateStore.value);
                return { type: actionType, payload: { clipId: 'clip-missing', localBeat: 1 } };
            }
            elasticAudioStore.set({ ...previousEditor, openClipId: 'clip-midi' });
            warpStateStore.set({
                states: {
                    ...previousWarpStates.states,
                    'clip-midi': {
                        enabled: true,
                        markers: [{ id: 'marker-conflict', originalBeat: 1, warpedBeat: 1, locked: false }],
                        stretchMode: 'repitch',
                        originalTempo: null,
                    },
                },
            });
            expectedWarpStates = structuredClone(warpStateStore.value);
            return { type: actionType, payload: { markerId: 'marker-conflict' } };
        },
        verifyRefusalNonEffects: () => {
            expect(warpStateStore.value).toEqual(expectedWarpStates);
            if (actionType === 'elasticAddMarker') {
                expect(warpStateStore.value?.states['clip-missing']).toBeUndefined();
            }
        },
        cleanup: () => {
            if (previousEditor) {
                elasticAudioStore.set(previousEditor);
            }
            if (previousWarpStates) {
                warpStateStore.set(previousWarpStates);
            }
            previousEditor = null;
            previousWarpStates = null;
            expectedWarpStates = null;
        },
    };
}

async function createDivergedAudioSourceAction(actionType: AudioSourceConflictActionType): Promise<AppAction> {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    takeLaneStore.hydrate();
    transportStore.set({ ...defaultTransportState, tempo: 120 });
    tempoMapStore.set({ changes: [] });
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: 'track-source', name: 'Source', kind: 'audio' })],
    });
    const clip = addClip({
        id: 'clip-source',
        trackId: 'track-source',
        startBeat: 0,
        endBeat: 8,
        name: 'Source clip',
        type: 'audio',
        audioBufferId: 'source-original',
        audioOffsetBeats: 0.5,
        audioOffsetSeconds: 0.25,
    });
    if (!clip) {
        throw new Error('Expected the canonical audio source fixture');
    }
    takeLaneStore.set({ lanes: [] });
    flushAutomergeStorageWrites();

    const trims = actionType === 'trimClipStart' || actionType === 'restoreAudioClipStartTrim';
    let forward: AppAction;
    if (trims) {
        forward = { type: 'trimClipStart', payload: { clipId: clip.id, newStartBeat: 2 } };
    } else {
        forward = { type: 'slipClipContent', payload: { clipId: clip.id, clipType: 'audio', offset: 0.7 } };
    }
    const handler = getCommandHandler(forward);
    const inverse = handler?.describe(forward).inverseAction;
    if (!handler || !inverse || inverse.type !== (trims ? 'restoreAudioClipStartTrim' : 'restoreAudioClipSlip')) {
        throw new Error('Expected an owner-captured audio source inverse');
    }
    const applyWrittenAction = async (action: AppAction): Promise<void> => {
        const result = await getCommandHandler(action)?.execute(action);
        if (result?.status !== 'written') {
            throw new Error(`Expected ${action.type} to write before source divergence`);
        }
        result.commitValidation?.release();
        flushAutomergeStorageWrites();
    };
    await applyWrittenAction(forward);

    let action: AppAction = inverse;
    if (actionType === forward.type) {
        await applyWrittenAction(inverse);
        handler.describe(forward);
        action = forward;
    } else if (getCommandHandler(inverse)?.validate?.(inverse, { actions: [inverse], actionIndex: 0 }) !== true) {
        throw new Error('Expected the captured audio inverse to validate before source divergence');
    }

    // The media-owner refusals are also covered by clipSessionMirrorRoundTrip's
    // audio trim replay and audioClipSlipSession's changed-media-owner fixture.
    mutateCrdtDoc<{ tracks: { tracks: Array<{ clips: Array<{ audioBufferId?: string }> }> } }>({
        id: 'root',
        changeFn: (document) => {
            document.tracks.tracks[0]!.clips[0]!.audioBufferId = 'source-peer';
        },
    });
    return action;
}

function createFermenterConflictFixture(): DivergedFixture {
    let releaseFixture = (): void => undefined;
    let verifyNonEffects = (): void => {
        throw new Error('Expected the admitted and diverged Fermenter fixture');
    };
    return {
        title: 'setFermenterPatch refuses a valid captured inverse after its raw source diverges',
        actionType: 'setFermenterPatch',
        createDivergedAction: async () => {
            const deviceId = 'fermenter-conflict';
            const productionDependencies = {
                clampDeviceParameterValue,
                getAllTracks,
                persistDevicePatch,
                resolveEligibleDeviceWriteTarget,
                updateDeviceParam,
                updateDevicePatch,
            };
            const audio = vi.fn<NonNullable<Parameters<typeof setFermenterDependencies>[0]['updateDevicePatch']>>();
            const previousFermenter = fermenterStore.value;
            const previousProject = projectStore.value;
            releaseFixture = () => {
                setFermenterDependencies(productionDependencies);
                fermenterStore.set(previousFermenter);
                projectStore.set(previousProject);
                clearUndoHistory();
                flushAutomergeStorageWrites();
            };
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Fermenter registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            clearUndoHistory();
            projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({
                            id: 'fermenter-owner',
                            name: 'Fermenter',
                            kind: 'midi',
                            withoutDefaultDevice: true,
                        }),
                        devices: [
                            {
                                id: deviceId,
                                type: 'fermenter',
                                name: 'Fermenter',
                                bypassed: false,
                                parameterValues: { filterCutoff: 600 },
                            },
                        ],
                    },
                ],
            });
            takeLaneStore.set({ lanes: [] });
            fermenterStore.set({});
            setFermenterDependencies({ ...productionDependencies, updateDevicePatch: audio });
            flushAutomergeStorageWrites();
            const rawDevice = () => {
                const document = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
                const device = document?.tracks.tracks[0]?.devices[0];
                if (!device || device.id !== deviceId) {
                    throw new Error('Expected the live raw Fermenter owner');
                }
                return device;
            };
            expect(rawDevice().deviceState).toBeUndefined();
            const baseline = hydrateFermenterFromProject(deviceId);
            if (!baseline) {
                throw new Error('Expected the public full-patch baseline');
            }
            const parameterIds = Object.entries(baseline).flatMap(([key, value]) => {
                if (typeof value === 'number') {
                    return [key];
                }
                return [];
            });
            for (const index of baseline.macros.keys()) {
                parameterIds.push(`macro${index}`);
            }
            const current = getPlannedDevicePatchState({
                deviceId,
                trackId: 'fermenter-owner',
                parameterIds,
            });
            if (!current) {
                throw new Error('Expected the public current raw patch footprint');
            }
            const nextPatch = structuredClone(baseline);
            nextPatch.name = 'Registry patch';
            nextPatch.filterCutoff = 1800;
            const before: DeviceStateChunkSnapshot = { version: 1, data: { patch: structuredClone(baseline) } };
            const after: DeviceStateChunkSnapshot = { version: 1, data: { patch: nextPatch } };
            const afterProject = {
                deviceState: after,
                parameterValues: structuredClone(current.state.parameterValues),
            };
            afterProject.parameterValues.filterCutoff = 1800;
            const action: Extract<AppAction, { type: 'setFermenterPatch' }> = {
                type: 'setFermenterPatch',
                payload: {
                    deviceId,
                    before,
                    after,
                    expectedCurrent: before,
                    beforeProject: structuredClone(current.state),
                    afterProject,
                    expectedProject: structuredClone(current.state),
                    expectedTrackId: current.trackId,
                    expectedDeviceIds: current.deviceIds,
                    expectedTrackFrozen: current.frozen,
                    label: 'Registry patch',
                },
            };
            await executeAppAction(action);
            expect(undoStore.value?.past).toHaveLength(1);
            expect(audio).toHaveBeenCalledOnce();
            expect(rawDevice()).toMatchObject({
                deviceState: { data: { patch: { name: 'Registry patch', filterCutoff: 1800 } } },
            });
            expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
            const entry = undoStore.value?.past[0];
            if (
                entry?.kind !== 'action' ||
                entry.action.type !== 'setFermenterPatch' ||
                entry.inverseAction?.type !== 'setFermenterPatch'
            ) {
                throw new Error('Expected actual whole-patch history and its captured inverse');
            }
            const inverse = entry.inverseAction;
            const handler = getCommandHandler(inverse);
            if (!handler) {
                throw new Error('Expected the registered Fermenter handler');
            }
            expect(handler.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
            const rawBeforeValidProbe = JSON.stringify(getCrdtDoc('root'));
            const projectionBeforeValidProbe = structuredClone(trackStore.value);
            const historyBeforeValidProbe = structuredClone(undoStore.value);
            {
                const transaction = runWithAutomergeStorageTransaction(undefined, () => handler.execute(inverse));
                let releaseProof: (() => void) | undefined;
                try {
                    if (transaction.status === 'threw') {
                        throw transaction.error;
                    }
                    const result = await transaction.value;
                    releaseProof = result?.commitValidation?.release;
                    expect(result?.status).toBe('written');
                    if (!result?.commitValidation) {
                        throw new Error('Expected a real owned inverse publication proof');
                    }
                    expect(result.commitValidation.beforeCommit()).toBeNull();
                    expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toBeUndefined();
                    expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.filterCutoff).toBe(600);
                    expect(JSON.stringify(getCrdtDoc('root'))).toBe(rawBeforeValidProbe);
                    expect(undoStore.value).toEqual(historyBeforeValidProbe);
                } finally {
                    try {
                        releaseProof?.();
                    } finally {
                        transaction.abort();
                    }
                }
            }
            expect(JSON.stringify(getCrdtDoc('root'))).toBe(rawBeforeValidProbe);
            expect(trackStore.value).toEqual(projectionBeforeValidProbe);
            expect(undoStore.value).toEqual(historyBeforeValidProbe);
            expect(audio).toHaveBeenCalledOnce();
            expect(handler.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
            const published = hydrateFermenterFromProject(deviceId);
            if (!published) {
                throw new Error('Expected the committed patch before raw divergence');
            }
            expect(published.name).toBe('Registry patch');
            const peerCutoff = published.filterCutoff === 1234 ? 2345 : 1234;
            mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.devices[0]!.parameterValues.filterCutoff = peerCutoff;
                },
            });
            trackStore.hydrate();
            expect(rawDevice().parameterValues.filterCutoff).toBe(peerCutoff);
            expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
            const rawBeforeRefusal = JSON.stringify(getCrdtDoc('root'));
            const projectionBeforeRefusal = structuredClone(trackStore.value);
            const historyBeforeRefusal = structuredClone(undoStore.value);
            verifyNonEffects = () => {
                expect(JSON.stringify(getCrdtDoc('root'))).toBe(rawBeforeRefusal);
                expect(trackStore.value).toEqual(projectionBeforeRefusal);
                expect(undoStore.value).toEqual(historyBeforeRefusal);
                expect(audio).toHaveBeenCalledOnce();
            };
            const divergedTransaction = runWithAutomergeStorageTransaction(undefined, () => handler.execute(inverse));
            let releaseDivergedProof: (() => void) | undefined;
            try {
                if (divergedTransaction.status === 'threw') {
                    throw divergedTransaction.error;
                }
                const result = await divergedTransaction.value;
                releaseDivergedProof = result?.commitValidation?.release;
                expect(result).toEqual({ status: 'conflict' });
                verifyNonEffects();
            } finally {
                try {
                    releaseDivergedProof?.();
                } finally {
                    divergedTransaction.abort();
                }
            }
            verifyNonEffects();
            return inverse;
        },
        verifyRefusalNonEffects: () => verifyNonEffects(),
        cleanup: () => releaseFixture(),
    };
}

async function createDivergedRelinkSourceAction(edit: 'source' | 'owner'): Promise<AppAction> {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [createTrack({ id: 'relink-track', name: 'Relink', kind: 'audio' })],
    });
    const ids = ['relink-a', 'relink-b'];
    for (const id of ids) {
        expect(
            addClip({
                id,
                trackId: 'relink-track',
                startBeat: 0,
                endBeat: 4,
                name: id,
                type: 'audio',
                audioBufferId: 'relink-original',
                audioOffsetBeats: 0.5,
            })
        ).not.toBeNull();
    }
    flushAutomergeStorageWrites();
    const track = trackStore.value?.tracks[0];
    if (!track) {
        throw new Error('Expected the authoritative relink track');
    }
    const action: Extract<AppAction, { type: 'relinkClipAudioSources' }> = {
        type: 'relinkClipAudioSources',
        payload: {
            targets: ids.map((clipId) => ({
                trackId: track.id,
                trackKind: track.kind,
                activeAlternativeId: track.activeAlternativeId,
                alternativeId: null,
                clipId,
                before: { audioBufferId: 'relink-original', audioOffsetBeats: 0.5 },
                after: { audioBufferId: 'relink-replacement', audioOffsetBeats: 0.5 },
            })),
        },
    };
    const handler = getCommandHandler(action);
    const inverse = handler?.describe(action).inverseAction;
    if (!handler || inverse?.type !== 'relinkClipAudioSources') {
        throw new Error('Expected the registered relink handler and its captured inverse');
    }
    expect(handler.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
    const transaction = runWithAutomergeStorageTransaction(undefined, () => handler.execute(action));
    if (transaction.status !== 'returned') {
        throw transaction.error;
    }
    const written = await transaction.value;
    const proof = written?.commitValidation;
    if (written?.status !== 'written' || !proof) {
        transaction.abort();
        throw new Error('Expected a valid relink before introducing divergence');
    }
    try {
        transaction.validateCommit(proof.beforeCommit);
        transaction.validateDocument(proof.documentId, proof.validateDocument, proof.beforeMutation);
        proof.release();
        transaction.commit();
    } catch (error) {
        transaction.abort();
        throw error;
    } finally {
        proof.release();
    }
    type Root = { tracks: NonNullable<typeof trackStore.value> };
    expect(getCrdtDoc<Root>('root')?.tracks.tracks[0]?.clips.map((clip) => clip.audioBufferId)).toEqual([
        'relink-replacement',
        'relink-replacement',
    ]);
    expect(handler.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
    mutateCrdtDoc<Root>({
        id: 'root',
        changeFn: (document) => {
            const owner = document.tracks.tracks[0]!;
            if (edit === 'source') {
                owner.clips[1]!.audioBufferId = 'relink-peer';
            } else {
                owner.kind = 'midi';
            }
        },
    });
    trackStore.hydrate();
    expect(handler.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(false);
    const beforeRaw = structuredClone(getCrdtDoc<Root>('root'));
    const beforeProjection = structuredClone(trackStore.value);
    const refusal = runWithAutomergeStorageTransaction(undefined, () => handler.execute(inverse));
    if (refusal.status !== 'returned') {
        throw refusal.error;
    }
    const refused = await refusal.value;
    try {
        expect(refused).toEqual({ status: 'conflict' });
        expect(getCrdtDoc<Root>('root')).toEqual(beforeRaw);
        expect(trackStore.value).toEqual(beforeProjection);
    } finally {
        refused?.commitValidation?.release();
        refusal.abort();
    }
    return inverse;
}

function getToasterConflictState(actionType: 'setToasterFactoryKit' | 'setToasterMasterGain', side: 'before' | 'peer') {
    if (actionType === 'setToasterFactoryKit') {
        return getToasterPresetDeviceState(side === 'before' ? '909-punchy' : 'trap-heavy');
    }
    return { version: 1, data: { kit: { masterGain: side === 'before' ? 0.4 : 0.8 } } };
}

function createToasterConflictFixture(actionType: 'setToasterFactoryKit' | 'setToasterMasterGain'): DivergedFixture {
    type ToasterRoot = { tracks: { tracks: Track[] } };
    let verifyNonEffects: (() => void) | undefined;
    return {
        title: `${actionType} refuses after its validated kit source diverges`,
        actionType,
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Toaster registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            const deviceId = 'toaster-conflict';
            const trackId = 'toaster-owner';
            const rawDevice = () => getCrdtDoc<ToasterRoot>('root')?.tracks.tracks[0]?.devices[0];
            const before = getToasterConflictState(actionType, 'before');
            const peer = getToasterConflictState(actionType, 'peer');
            if (!before || !peer) {
                throw new Error('Expected both factory kits');
            }
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({ id: trackId, name: 'Toaster', kind: 'midi', withoutDefaultDevice: true }),
                        devices: [
                            {
                                id: deviceId,
                                name: 'Toaster',
                                type: 'toaster',
                                bypassed: false,
                                parameterValues: {},
                                deviceState: before,
                            },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            expect(rawDevice()?.deviceState).toEqual(before);

            const owner = { trackId, deviceId, deviceIds: [deviceId] };
            let inverse: AppAction;
            if (actionType === 'setToasterFactoryKit') {
                inverse = { type: actionType, payload: { ...owner, label: 'Load Rye 909', before, after: null } };
            } else {
                inverse = {
                    type: actionType,
                    payload: { ...owner, before: { kind: 'value', value: 0.4 }, after: { kind: 'missing-gain' } },
                };
            }
            expect(getCommandHandler(inverse)?.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
            mutateCrdtDoc<ToasterRoot>({
                id: 'root',
                changeFn: (document) => {
                    const device = document.tracks.tracks[0]?.devices[0];
                    if (!device) {
                        throw new Error('Expected the Toaster before the peer write');
                    }
                    device.deviceState = peer;
                },
            });
            trackStore.hydrate();
            expect(rawDevice()?.deviceState).toEqual(peer);
            verifyNonEffects = () => {
                expect(rawDevice()?.deviceState).toEqual(peer);
                expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
            };
            return inverse;
        },
        verifyRefusalNonEffects: () => {
            if (!verifyNonEffects) {
                throw new Error('Expected the diverged Toaster fixture');
            }
            verifyNonEffects();
        },
    };
}

function createMidiFxConflictFixture(
    actionType: 'addMidiFx' | 'removeMidiFx' | 'bypassMidiFx' | 'updateMidiFxParam'
): DivergedFixture {
    let previousTrackState: NonNullable<typeof trackStore.value> | null = null;
    let verifyNonEffects: (() => void) | undefined;
    return {
        title: `${actionType} refuses to write against a diverged MIDI FX chain`,
        actionType,
        createDivergedAction: () => {
            const current = trackStore.value ?? { ...defaultTrackState, tracks: [] };
            previousTrackState = structuredClone(current);
            const midiTrack: Track = {
                ...createTrack({ id: 'midi-fx-live', name: 'MIDI FX Live', kind: 'midi', withoutDefaultDevice: true }),
                midiFx: [
                    {
                        id: 'fx-live',
                        name: 'Arpeggiator',
                        type: 'arp',
                        bypassed: false,
                        parameterValues: { rate: 0.25 },
                    },
                ],
            };
            const seededState = {
                ...current,
                tracks: [...current.tracks, midiTrack],
            };
            setTrackStoreState(seededState);
            const expectedAfterRefusal = structuredClone(trackStore.value);
            verifyNonEffects = () => {
                expect(trackStore.value).toEqual(expectedAfterRefusal);
            };
            if (actionType === 'addMidiFx') {
                return {
                    type: 'addMidiFx',
                    payload: {
                        trackId: 'midi-fx-live',
                        fxType: 'velocity',
                        name: 'Velocity',
                        fxId: 'fx-new',
                        expectedMidiFxIds: [],
                    },
                };
            }
            if (actionType === 'removeMidiFx') {
                return {
                    type: 'removeMidiFx',
                    payload: {
                        trackId: 'midi-fx-live',
                        fxId: 'fx-live',
                        expectedMidiFxIds: ['fx-live'],
                        expectedFx: {
                            id: 'fx-live',
                            name: 'Renamed elsewhere',
                            type: 'arp',
                            bypassed: false,
                            parameterValues: { rate: 0.25 },
                        },
                    },
                };
            }
            if (actionType === 'bypassMidiFx') {
                return {
                    type: 'bypassMidiFx',
                    payload: {
                        trackId: 'midi-fx-live',
                        fxId: 'fx-live',
                        bypassed: false,
                        expectedBypassed: true,
                    },
                };
            }
            return {
                type: 'updateMidiFxParam',
                payload: {
                    trackId: 'midi-fx-live',
                    fxId: 'fx-live',
                    paramId: 'rate',
                    value: 0.5,
                    expectedValue: 0.75,
                    expectedValuePresent: true,
                },
            };
        },
        verifyRefusalNonEffects: () => verifyNonEffects?.(),
        cleanup: () => {
            if (previousTrackState) {
                setTrackStoreState(previousTrackState);
                previousTrackState = null;
            }
        },
    };
}

function createBacteriaConflictFixture(): DivergedFixture {
    type BacteriaRoot = { tracks: { tracks: Track[] } };
    const deviceId = 'bacteria-conflict';
    const trackId = 'bacteria-owner';
    const rawDevice = () => getCrdtDoc<BacteriaRoot>('root')?.tracks.tracks[0]?.devices[0];
    return {
        title: 'setBacteriaFactoryPatch refuses after a validated leaf source diverges',
        actionType: 'setBacteriaFactoryPatch',
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Bacteria registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            const owner = createTrack({ id: trackId, name: 'Bacteria', kind: 'audio' });
            const device = {
                id: deviceId,
                name: 'Bacteria',
                type: 'bacteria',
                bypassed: false,
                parameterValues: { band2_bitDepth: 4 },
            };
            setTrackStoreState({ ...defaultTrackState, tracks: [{ ...owner, devices: [device] }] });
            flushAutomergeStorageWrites();
            expect(rawDevice()).toEqual(device);

            const inverse = {
                type: 'setBacteriaFactoryPatch',
                payload: {
                    trackId,
                    deviceId,
                    deviceIds: [deviceId],
                    label: 'Load Bitcrush Cascade',
                    before: { name: 'Bitcrush Cascade', deviceState: null, parameterValues: { band2_bitDepth: 4 } },
                    after: { name: 'Init', deviceState: null, parameterValues: { band2_bitDepth: null } },
                    deviceStateDataKeys: ['modAssignments'],
                },
            } satisfies AppAction;
            expect(getCommandHandler(inverse)?.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
            mutateCrdtDoc<BacteriaRoot>({
                id: 'root',
                changeFn: (document) => {
                    const target = document.tracks.tracks[0]?.devices[0];
                    if (!target) {
                        throw new Error('Expected the Bacteria device before the peer write');
                    }
                    target.parameterValues.band2_bitDepth = 9;
                },
            });
            trackStore.hydrate();
            expect(rawDevice()?.parameterValues).toEqual({ band2_bitDepth: 9 });
            return inverse;
        },
        verifyRefusalNonEffects: () => {
            expect(rawDevice()?.parameterValues).toEqual({ band2_bitDepth: 9 });
            expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
        },
    };
}

function createGlutenConflictFixture(): DivergedFixture {
    type GlutenRoot = { tracks: { tracks: Track[] } };
    let verifyNonEffects: (() => void) | undefined;
    return {
        title: 'setGlutenFactoryPreset refuses when a peer changes a captured parameter after validation',
        actionType: 'setGlutenFactoryPreset',
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Gluten registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();

            const descriptor = getPluginById('gluten');
            if (!descriptor) {
                throw new Error('Expected the Gluten device descriptor');
            }
            const before = Object.fromEntries(descriptor.parameters.map(({ id }) => [id, null]));
            const defaults = Object.fromEntries(
                descriptor.parameters.map(({ id, defaultValue }) => [id, defaultValue])
            );
            const after = {
                ...defaults,
                threshold: -12,
                ratio: 2,
                attack: 30,
                autoRelease: 1,
                knee: 10,
                range: 10,
            };
            const deviceId = 'gluten-conflict';
            const trackId = 'gluten-owner';
            const rawDevice = () => getCrdtDoc<GlutenRoot>('root')?.tracks.tracks[0]?.devices[0];
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({ id: trackId, name: 'Gluten', kind: 'audio', withoutDefaultDevice: true }),
                        devices: [
                            { id: deviceId, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: after },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            expect(rawDevice()?.parameterValues).toEqual(after);

            const inverse = {
                type: 'setGlutenFactoryPreset',
                payload: {
                    trackId,
                    deviceId,
                    deviceIds: [deviceId],
                    presetId: 'glue-gentle',
                    before: after,
                    after: before,
                },
            } satisfies AppAction;
            const handler = getCommandHandler(inverse);
            const context = { actions: [inverse], actionIndex: 0 };
            expect(handler?.validate?.(inverse, context)).toBe(true);
            expect(handler?.describe?.(inverse, context)?.label).toBe('Load Gentle Glue');

            mutateCrdtDoc<GlutenRoot>({
                id: 'root',
                changeFn: (document) => {
                    const device = document.tracks.tracks[0]?.devices[0];
                    if (!device) {
                        throw new Error('Expected Gluten before the peer write');
                    }
                    device.parameterValues = { ...device.parameterValues, threshold: -15 };
                },
            });
            trackStore.hydrate();
            const peer = { ...after, threshold: -15 };
            expect(rawDevice()?.parameterValues).toEqual(peer);
            verifyNonEffects = () => {
                expect(rawDevice()?.parameterValues).toEqual(peer);
                expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
            };
            return inverse;
        },
        verifyRefusalNonEffects: () => {
            if (!verifyNonEffects) {
                throw new Error('Expected the diverged Gluten fixture');
            }
            verifyNonEffects();
        },
    };
}

function createCrustConflictFixture(): DivergedFixture {
    type CrustRoot = { tracks: { tracks: Track[] } };
    let verifyNonEffects: (() => void) | undefined;
    return {
        title: 'setCrustFactoryPreset refuses when a peer changes a captured parameter after validation',
        actionType: 'setCrustFactoryPreset',
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Crust registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();

            const after = {
                gain: 0,
                ceiling: -0.3,
                style: 0,
                algorithm: 0,
                lookahead: 2,
                attack: 0,
                release: 0,
                attackAuto: 1,
                releaseAuto: 1,
                channelLinkTransient: 100,
                channelLinkRelease: 100,
                truePeak: 1,
                oversampling: 8,
                satEnabled: 0,
                satAlgorithm: 0,
                satDrive: 0,
                satMix: 0,
                deltaListen: 0,
                unityGain: 0,
                multiBand: 0,
                crossover1: 80,
                crossover2: 2000,
                scHpfEnabled: 0,
                scHpfFreq: 60,
                stereoMode: 0,
                dither: 0,
                outputBitDepth: 24,
            };
            const before = Object.fromEntries(Object.keys(after).map((key) => [key, null]));
            const deviceId = 'crust-conflict';
            const trackId = 'crust-owner';
            const rawDevice = () => getCrdtDoc<CrustRoot>('root')?.tracks.tracks[0]?.devices[0];
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({ id: trackId, name: 'Crust', kind: 'audio', withoutDefaultDevice: true }),
                        devices: [
                            { id: deviceId, name: 'Crust', type: 'crust', bypassed: false, parameterValues: after },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            const rawTrack = getCrdtDoc<CrustRoot>('root')?.tracks.tracks[0];
            const original = rawDevice();
            if (!rawTrack || !original) {
                throw new Error('Expected the original Crust owner');
            }
            expect(original.parameterValues).toEqual(after);
            const trackObjectId = getObjectId(rawTrack);
            const deviceObjectId = getObjectId(original);
            if (!trackObjectId || !deviceObjectId) {
                throw new Error('Expected raw Crust object identities');
            }

            const inverse = {
                type: 'setCrustFactoryPreset',
                payload: {
                    trackId,
                    deviceId,
                    trackObjectId,
                    deviceObjectId,
                    deviceIds: [deviceId],
                    presetId: 'transparent-master',
                    before: after,
                    after: before,
                },
            } satisfies AppAction;
            const handler = getCommandHandler(inverse);
            const context = { actions: [inverse], actionIndex: 0 };
            expect(handler?.validate?.(inverse, context)).toBe(true);
            expect(handler?.describe?.(inverse, context)?.label).toBe('Load Transparent Master');

            mutateCrdtDoc<CrustRoot>({
                id: 'root',
                changeFn: (document) => {
                    const device = document.tracks.tracks[0]?.devices[0];
                    if (!device) {
                        throw new Error('Expected Crust before the peer write');
                    }
                    device.parameterValues = { ...device.parameterValues, gain: 1 };
                },
            });
            trackStore.hydrate();
            const peer = { ...after, gain: 1 };
            expect(rawDevice()?.parameterValues).toEqual(peer);
            verifyNonEffects = () => {
                expect(rawDevice()?.parameterValues).toEqual(peer);
                expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
            };
            return inverse;
        },
        verifyRefusalNonEffects: () => {
            if (!verifyNonEffects) {
                throw new Error('Expected the diverged Crust fixture');
            }
            verifyNonEffects();
        },
    };
}

function createGrinderConflictFixture(): DivergedFixture {
    type Root = { tracks: { tracks: Track[] } };
    let peer: Record<string, number> | undefined;
    return {
        title: 'setGrinderFactoryPreset refuses when a peer changes a captured parameter after validation',
        actionType: 'setGrinderFactoryPreset',
        reason: 'Grinder preset source changed.',
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Grinder registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({
                            id: 'grinder-owner',
                            name: 'Grinder',
                            kind: 'audio',
                            withoutDefaultDevice: true,
                        }),
                        devices: [
                            {
                                id: 'grinder-conflict',
                                name: 'Grinder',
                                type: 'grinder',
                                bypassed: false,
                                parameterValues: { master: 999 },
                            },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            const capture = captureRectifierHeavyPreset('grinder-conflict');
            if (!capture) {
                throw new Error('Expected Grinder capture');
            }
            const action = {
                type: 'setGrinderFactoryPreset',
                payload: {
                    trackId: capture.trackId,
                    deviceId: capture.deviceId,
                    deviceIds: capture.deviceIds,
                    ownerIncarnation: capture.ownerIncarnation,
                    presetId: 'gr-rectifier-heavy',
                    before: capture.before.parameterValues,
                    after: capture.after.parameterValues,
                },
            } satisfies AppAction;
            const handler = getCommandHandler(action);
            const context = { actions: [action], actionIndex: 0 };
            expect(handler?.validate?.(action, context)).toBe(true);
            expect(handler?.describe?.(action, context)?.label).toBe('Load Rectifier Heavy');
            mutateCrdtDoc<Root>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.devices[0]!.parameterValues.master = 3;
                },
            });
            trackStore.hydrate();
            peer = { master: 3 };
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(getCrdtDoc<Root>('root')?.tracks.tracks[0]?.devices[0]?.parameterValues).toEqual(peer);
        },
    };
}

function createLevainConflictFixture(): DivergedFixture {
    type LevainRoot = { tracks: { tracks: Track[] } };
    let verifyNonEffects: (() => void) | undefined;
    return {
        title: 'setLevainIdentity refuses after a validated articulation source diverges',
        actionType: 'setLevainIdentity',
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Levain registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            const deviceId = 'levain-conflict';
            const trackId = 'levain-owner';
            const rawDevice = () => getCrdtDoc<LevainRoot>('root')?.tracks.tracks[0]?.devices[0];
            const before = { version: 1, data: { instrumentId: 'violin-1', currentArticulation: 'sustain' } };
            const after = { version: 1, data: { instrumentId: 'violin-1', currentArticulation: 'staccato' } };
            const peer = { version: 1, data: { instrumentId: 'violin-1', currentArticulation: 'legato' } };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({ id: trackId, name: 'Levain', kind: 'midi', withoutDefaultDevice: true }),
                        devices: [
                            {
                                id: deviceId,
                                name: 'Levain',
                                type: 'levain',
                                bypassed: false,
                                parameterValues: {},
                                deviceState: before,
                            },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            expect(rawDevice()?.deviceState).toEqual(before);

            const inverse = {
                type: 'setLevainIdentity',
                payload: {
                    kind: 'articulation',
                    trackId,
                    deviceId,
                    deviceIds: [deviceId],
                    label: 'Select staccato',
                    missingDeviceState: { version: 1, data: { instrumentId: 'violin-1' } },
                    before: { deviceState: before, parameterValues: {} },
                    after: { deviceState: after, parameterValues: {} },
                },
            } satisfies AppAction;
            expect(getCommandHandler(inverse)?.validate?.(inverse, { actions: [inverse], actionIndex: 0 })).toBe(true);
            mutateCrdtDoc<LevainRoot>({
                id: 'root',
                changeFn: (document) => {
                    const device = document.tracks.tracks[0]?.devices[0];
                    if (!device) {
                        throw new Error('Expected the Levain before the peer write');
                    }
                    device.deviceState = peer;
                },
            });
            trackStore.hydrate();
            expect(rawDevice()?.deviceState).toEqual(peer);
            verifyNonEffects = () => {
                expect(rawDevice()?.deviceState).toEqual(peer);
                expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
            };
            return inverse;
        },
        verifyRefusalNonEffects: () => {
            if (!verifyNonEffects) {
                throw new Error('Expected the diverged Levain fixture');
            }
            verifyNonEffects();
        },
    };
}

function createProofConflictFixture(): DivergedFixture {
    type Root = { tracks: { tracks: Track[] } };
    const deviceId = 'proof-conflict';
    const trackId = 'proof-owner';
    const peer = { target_mode: 4, target_lufs: -16, lim_ceiling: -3 };
    const rawDevice = () => getCrdtDoc<Root>('root')?.tracks.tracks[0]?.devices[0];

    return {
        title: 'setProofPatchSelection refuses replay after a peer changes the captured target pair',
        actionType: 'setProofPatchSelection',
        createDivergedAction: async () => {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
            const transition = runProjectLoadTransaction();
            expect(await transition.prepare()).toBe(true);
            expect(transition.activate()).toBe(true);
            resetCrdtProjectAuthority('Proof registry conflict fixture');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();

            const before = { target_mode: 3, target_lufs: -23 };
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [
                    {
                        ...createTrack({ id: trackId, name: 'Proof', kind: 'audio', withoutDefaultDevice: true }),
                        devices: [
                            { id: deviceId, name: 'Proof', type: 'proof', bypassed: false, parameterValues: before },
                        ],
                    },
                ],
            });
            flushAutomergeStorageWrites();
            expect(rawDevice()?.parameterValues).toEqual(before);

            const inverse = {
                type: 'setProofPatchSelection',
                payload: {
                    trackId,
                    deviceId,
                    deviceIds: [deviceId],
                    selection: { kind: 'target', target: 'broadcast' },
                    before: { parameters: before, name: 'Init', presetId: null },
                    after: { parameters: { target_mode: null, target_lufs: -18 }, name: 'Init', presetId: null },
                },
            } satisfies AppAction;
            const handler = getCommandHandler(inverse);
            const context = { actions: [inverse], actionIndex: 0 };
            expect(handler?.validate?.(inverse, context)).toBe(true);
            expect(handler?.describe?.(inverse, context)?.label).toBe('Set Proof target to Broadcast');
            mutateCrdtDoc<Root>({
                id: 'root',
                changeFn: (document) => {
                    const device = document.tracks.tracks[0]?.devices[0];
                    if (!device) {
                        throw new Error('Expected Proof before the peer write');
                    }
                    device.parameterValues = peer;
                },
            });
            trackStore.hydrate();
            expect(rawDevice()?.parameterValues).toEqual(peer);
            return inverse;
        },
        verifyRefusalNonEffects: () => {
            expect(rawDevice()?.parameterValues).toEqual(peer);
            expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(rawDevice());
        },
    };
}

function createLoopSlotConflictFixture(): DivergedFixture {
    let previousState: typeof loopStationStore.value = null;
    let installedSlots: NonNullable<typeof loopStationStore.value>['slots'] | undefined;
    return {
        title: 'editLoopStationSlot refuses an already created pad on a live track',
        actionType: 'editLoopStationSlot',
        reason: 'The loop slot already exists or its track changed.',
        createDivergedAction: async () => {
            previousState = loopStationStore.value;
            if (!previousState) {
                throw new Error('Expected the live Loop Station store');
            }
            const pad = { id: 'pad-already-created', trackId: 'track-live', row: 0, column: 0 };
            const action: AppAction = { type: 'editLoopStationSlot', payload: { kind: 'create', pad } };
            const result = await getCommandHandler(action)?.execute(action);
            if (result?.status !== 'written' || !result.afterCommit) {
                throw new Error('Expected the first pad creation to publish');
            }
            await result.afterCommit();

            const slots = loopStationStore.value?.slots;
            expect(slots).toContainEqual(expect.objectContaining({ ...pad, state: 'empty' }));
            installedSlots = structuredClone(slots);
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(loopStationStore.value?.slots).toEqual(installedSlots);
        },
        cleanup: () => {
            if (previousState) {
                loopStationStore.set(previousState);
            }
        },
    };
}

const CONFLICT_CAPABLE_FIXTURES: readonly DivergedFixture[] = [
    {
        title: 'setDeviceState refuses a guarded write after its source diverges',
        actionType: 'setDeviceState',
        createDivergedAction: () => {
            const track = createTrack({ id: 'track-live', name: 'Live', kind: 'audio', withoutDefaultDevice: true });
            const device = {
                id: 'device-live',
                type: 'bacteria',
                name: 'Bacteria',
                bypassed: false,
                parameterValues: {},
                deviceState: { version: 1, data: { sibling: 'peer' } },
            };
            setTrackStoreState({ ...defaultTrackState, tracks: [{ ...track, devices: [device] }] });
            return {
                type: 'setDeviceState',
                payload: {
                    deviceId: device.id,
                    state: { version: 1, data: { sibling: 'local' } },
                    precondition: {
                        trackId: track.id,
                        version: 1,
                        before: { version: 1, data: { sibling: 'original' } },
                    },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual({
                version: 1,
                data: { sibling: 'peer' },
            });
        },
    },
    createFermenterConflictFixture(),
    createToasterConflictFixture('setToasterFactoryKit'),
    createToasterConflictFixture('setToasterMasterGain'),
    createBacteriaConflictFixture(),
    createGlutenConflictFixture(),
    createCrustConflictFixture(),
    createGrinderConflictFixture(),
    createLevainConflictFixture(),
    createProofConflictFixture(),
    createLoopSlotConflictFixture(),
    ...(['source', 'owner'] as const).map((edit) => ({
        title: `relinkClipAudioSources refuses an otherwise valid replay after its ${edit} changes`,
        actionType: 'relinkClipAudioSources',
        createDivergedAction: () => createDivergedRelinkSourceAction(edit),
    })),
    {
        title: 'enableWarping refuses a missing audio target',
        actionType: 'enableWarping',
        divergedAction: { type: 'enableWarping', payload: { clipId: 'clip-missing' } },
        reason: 'Audio warping requires an existing audio clip.',
    },
    {
        title: 'enableWarping refuses an existing MIDI target',
        actionType: 'enableWarping',
        divergedAction: { type: 'enableWarping', payload: { clipId: 'clip-midi' } },
        reason: 'Audio warping requires an existing audio clip.',
    },
    {
        title: 'restoreChordTrackState refuses an undo over a chord track edited since the command it undoes',
        actionType: 'restoreChordTrackState',
        createDivergedAction: () => {
            const live = {
                enabled: true,
                events: [{ id: 'chord-live', beat: 0, root: 0, quality: 'major' as const, duration: 4 }],
            };
            chordTrackStore.set(live);
            return {
                type: 'restoreChordTrackState',
                payload: {
                    expected: { enabled: false, events: [] },
                    replacement: {
                        enabled: true,
                        events: [{ id: 'chord-replaced', beat: 4, root: 7, quality: 'minor' as const, duration: 2 }],
                    },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(chordTrackStore.value).toEqual({
                enabled: true,
                events: [{ id: 'chord-live', beat: 0, root: 0, quality: 'major', duration: 4 }],
            });
        },
        cleanup: () => {
            chordTrackStore.set({ enabled: false, events: [] });
        },
    },
    {
        title: 'setClipWarpState refuses a missing audio target',
        actionType: 'setClipWarpState',
        divergedAction: {
            type: 'setClipWarpState',
            payload: {
                clipId: 'clip-missing',
                warpState: { enabled: true, markers: [], stretchMode: 'repitch', originalTempo: null },
            },
        },
        reason: 'Warp state requires an existing audio clip.',
    },
    {
        title: 'setClipWarpState refuses an existing MIDI target',
        actionType: 'setClipWarpState',
        divergedAction: {
            type: 'setClipWarpState',
            payload: {
                clipId: 'clip-midi',
                warpState: { enabled: true, markers: [], stretchMode: 'repitch', originalTempo: null },
            },
        },
        reason: 'Warp state requires an existing audio clip.',
    },
    {
        // The live clip carries no warp state; the guard expects an enabled one.
        title: 'setClipWarpState refuses to write when the expected warp state diverges',
        actionType: 'setClipWarpState',
        divergedAction: {
            type: 'setClipWarpState',
            payload: {
                clipId: 'clip-live',
                warpState: { enabled: false, markers: [], stretchMode: 'repitch', originalTempo: null },
                expectedWarpState: { enabled: true, markers: [], stretchMode: 'repitch', originalTempo: null },
            },
        },
        reason: 'The clip warp state changed since this edit was captured.',
    },
    createElasticMarkerConflictFixture('elasticAddMarker'),
    createElasticMarkerConflictFixture('elasticRemoveMarker'),
    createElasticMarkerConflictFixture('elasticToggleMarkerLock'),
    ...(['trimClipStart', 'restoreAudioClipStartTrim', 'restoreAudioClipSlip'] as const).map((actionType) => ({
        title: `${actionType} refuses a captured edit after its media owner diverges`,
        actionType,
        createDivergedAction: () => createDivergedAudioSourceAction(actionType),
    })),
    {
        title: 'replaceOriginalMidiBaseRow refuses a peer-edited row',
        actionType: 'replaceOriginalMidiBaseRow',
        createDivergedAction: () => createDivergedMidiRowAction('base'),
    },
    {
        title: 'replaceOriginalMidiTakeRow refuses a peer-edited frozen row',
        actionType: 'replaceOriginalMidiTakeRow',
        createDivergedAction: () => createDivergedMidiRowAction('take'),
    },
    {
        title: 'setTempo refuses a changed pinned scalar before source capture',
        actionType: 'setTempo',
        divergedAction: { type: 'setTempo', payload: { bpm: 133, expectedBpm: 99, tempoChangeId: null } },
    },
    {
        title: 'restoreTempoEdit refuses a changed pinned scalar without source writes',
        actionType: 'restoreTempoEdit',
        divergedAction: {
            type: 'restoreTempoEdit',
            payload: {
                bpm: 120,
                expectedBpm: 99,
                tempoChangeId: null,
                sourceDirection: 'restore',
                audioSourcePromotion: { version: 1, clips: [], takes: [], regions: [], gaps: [], gapFieldPresence: [] },
            },
        },
    },
    // The live transport holds the default 1 count-in bar and 2 pre-roll bars, both off.
    {
        title: 'setCountInBars refuses to write against a diverged bar count',
        actionType: 'setCountInBars',
        divergedAction: { type: 'setCountInBars', payload: { bars: 3, expectedBars: 5 } },
    },
    {
        title: 'setPreRollBars refuses to write against a diverged bar count',
        actionType: 'setPreRollBars',
        divergedAction: { type: 'setPreRollBars', payload: { bars: 3, expectedBars: 5 } },
    },
    {
        title: 'toggleCountIn refuses to write against a diverged state',
        actionType: 'toggleCountIn',
        divergedAction: { type: 'toggleCountIn', payload: { enabled: false, expectedEnabled: true } },
    },
    {
        title: 'togglePreRoll refuses to write against a diverged state',
        actionType: 'togglePreRoll',
        divergedAction: { type: 'togglePreRoll', payload: { enabled: false, expectedEnabled: true } },
    },
    {
        title: 'restoreLoopRegion refuses to write against a collaborator loop edit',
        actionType: 'restoreLoopRegion',
        divergedAction: {
            type: 'restoreLoopRegion',
            payload: {
                expected: { loopStart: 0, loopEnd: 4, isLooping: true },
                replacement: { loopStart: 0, loopEnd: 0, isLooping: false },
            },
        },
    },
    {
        title: 'restoreSoloSafe refuses to write against a diverged solo-safe state',
        actionType: 'restoreSoloSafe',
        divergedAction: {
            type: 'restoreSoloSafe',
            payload: { trackId: 'track-live', expected: true, replacement: false },
        },
    },
    {
        // Live selection is take-a in [2,4); the captured forward guard expects take-b.
        title: 'setCompRegion refuses to write against a diverged interval',
        actionType: 'setCompRegion',
        divergedAction: {
            type: 'setCompRegion',
            payload: {
                laneId: 'lane-live',
                trackId: 'track-comp',
                startBeat: 2,
                endBeat: 4,
                takeId: 'take-b',
                expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }],
                replacement: [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }],
            },
        },
    },
    {
        title: 'removeCompRegion refuses to write against a diverged interval',
        actionType: 'removeCompRegion',
        divergedAction: {
            type: 'removeCompRegion',
            payload: {
                laneId: 'lane-live',
                trackId: 'track-comp',
                startBeat: 2,
                endBeat: 4,
                expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }],
                replacement: [],
            },
        },
    },
    {
        // Live selection is take-a in [2,4); the captured replay guard expects take-b.
        title: 'restoreCompRegionInterval refuses to write against a diverged interval',
        actionType: 'restoreCompRegionInterval',
        divergedAction: {
            type: 'restoreCompRegionInterval',
            payload: {
                laneId: 'lane-live',
                trackId: 'track-comp',
                startBeat: 2,
                endBeat: 4,
                expected: [{ startBeat: 2, endBeat: 4, takeId: 'take-b' }],
                replacement: [{ startBeat: 2, endBeat: 4, takeId: 'take-a' }],
            },
        },
    },
    {
        // Live point 'automation-point' was changed from the captured value 0.9 to 0.4.
        title: 'restoreAutomationPointPresence refuses a changed captured point',
        actionType: 'restoreAutomationPointPresence',
        divergedAction: {
            type: 'restoreAutomationPointPresence',
            payload: {
                laneId: 'automation-follower',
                owner: { trackId: 'track-live', parameterId: 'gain', linkedLaneId: 'automation-source' },
                point: { id: 'automation-point', beat: 4, value: 0.9, curve: 'linear', tension: 0 },
                equalBeatIndex: 0,
                expectedEqualBeatPoints: [],
                expectedPresence: 'present',
                replacementPresence: 'absent',
            },
        },
    },
    {
        title: 'insertAutomationLanePoints refuses a lane that follows another lane',
        actionType: 'insertAutomationLanePoints',
        divergedAction: {
            type: 'insertAutomationLanePoints',
            payload: {
                laneId: 'automation-follower',
                owner: { trackId: 'track-live', parameterId: 'gain' },
                insertion: { kind: 'shape', shape: 'random', startBeat: 4, endBeat: 8 },
            },
        },
        reason: 'Lane "Gain" follows automation lane automation-source; transform its source lane instead.',
    },
    {
        title: 'restoreAutomationLanePoints refuses a diverged recorded-lane snapshot',
        actionType: 'restoreAutomationLanePoints',
        divergedAction: {
            type: 'restoreAutomationLanePoints',
            payload: {
                laneId: 'automation-follower',
                points: [],
                expectedPoints: [{ id: 'automation-point', beat: 4, value: 0.9, curve: 'linear', tension: 0 }],
            },
        },
    },
    {
        // Live lane 'automation-follower' still holds 'automation-point', which no earlier
        // member of the undo batch removes.
        title: 'removeAutomationLane refuses to remove a lane holding a point it did not create',
        actionType: 'removeAutomationLane',
        divergedAction: { type: 'removeAutomationLane', payload: { laneId: 'automation-follower' } },
    },
    {
        // Live track muted=false; the guard expects muted=true.
        title: 'muteTrack refuses to write against a diverged document',
        actionType: 'muteTrack',
        divergedAction: { type: 'muteTrack', payload: { trackId: 'track-live', muted: true, expectedMuted: true } },
    },
    {
        // Live track name 'Live'; the guard expects 'Stale' (a collaborator renamed it).
        title: 'renameTrack refuses to write against a diverged track name',
        actionType: 'renameTrack',
        divergedAction: {
            type: 'renameTrack',
            payload: { trackId: 'track-live', name: 'Renamed', expectedName: 'Stale' },
        },
    },
    {
        // Live track notes are '' (the model default, `models/Track.ts`); the guard expects 'Stale' (a collaborator edited them).
        title: 'setTrackNotes refuses to write against a diverged track notes value',
        actionType: 'setTrackNotes',
        divergedAction: {
            type: 'setTrackNotes',
            payload: { trackId: 'track-live', notes: 'Updated', expectedNotes: 'Stale' },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks.find((track) => track.id === 'track-live')?.notes).toBe('');
        },
    },
    {
        // Live clip color '#ff0000'; the guard expects '#0000ff'.
        title: 'setClipColor refuses to write against a diverged document',
        actionType: 'setClipColor',
        divergedAction: {
            type: 'setClipColor',
            payload: { clipId: 'clip-live', color: '#00ff00', expectedColor: '#0000ff' },
        },
    },
    {
        // Live clip has followAction === undefined; the guard expects 'play_next'.
        title: 'setClipFollowAction refuses to write against a diverged followAction',
        actionType: 'setClipFollowAction',
        divergedAction: {
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-live', followAction: 'stop', expectedFollowAction: 'play_next' },
        },
        verifyRefusalNonEffects: () => {
            const clip = trackStore.value?.tracks
                .find((track) => track.id === 'track-live')
                ?.clips.find((candidate) => candidate.id === 'clip-live');
            expect(clip).toBeDefined();
            expect(clip?.followAction).toBeUndefined();
            expect(Object.hasOwn(clip!, 'followAction')).toBe(false);
        },
    },
    {
        // Live clip carries no matching expected audioBufferId; the guard expects 'stale-buf'.
        title: 'setClipDenoiseAudio refuses to write against a diverged audio buffer',
        actionType: 'setClipDenoiseAudio',
        divergedAction: {
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: 'clip-live',
                audioBufferId: 'denoised-buf',
                originalAudioBufferId: 'stale-buf',
                denoisedAudioBufferId: 'denoised-buf',
                expectedAudioBufferId: 'stale-buf',
            },
        },
    },
    {
        // The write was planned over a linear pan lane; live, the segment its range starts in has
        // since been reshaped to exponential, which the write cannot cut without redrawing the
        // curve outside the range, so it writes nothing.
        title: 'automateParameterRange refuses to write over a lane reshaped since it was planned',
        actionType: 'automateParameterRange',
        divergedAction: {
            type: 'automateParameterRange',
            payload: {
                trackId: 'track-live',
                parameterId: 'pan',
                range: { startBeat: 2, endBeat: 4 },
                startBeat: 2,
                endBeat: 4,
                value: 0,
                writeId: 'automation-range-diverged',
            },
        },
        reason: 'The range start at beat 2 falls inside a exponential segment, and cutting it would redraw the curve outside the range.',
    },
    {
        // fadeIn guard alone: live fadeInBeats=0, the guard expects 4, and the
        // fadeOut guard is left out so only the fadeIn disjunct can refuse.
        title: 'setClipFade refuses to write when only the fadeIn guard diverges',
        actionType: 'setClipFade',
        divergedAction: {
            type: 'setClipFade',
            payload: { clipId: 'clip-live', fadeInBeats: 1, fadeOutBeats: 0, expectedFadeInBeats: 4 },
        },
    },
    {
        // fadeOut guard alone: live fadeOutBeats=0, the guard expects 4, and
        // the fadeIn guard is left out so only the fadeOut disjunct can refuse.
        title: 'setClipFade refuses to write when only the fadeOut guard diverges',
        actionType: 'setClipFade',
        divergedAction: {
            type: 'setClipFade',
            payload: { clipId: 'clip-live', fadeInBeats: 0, fadeOutBeats: 1, expectedFadeOutBeats: 4 },
        },
    },
    {
        // Live lane selects 'take-live'; the guard expects 'take-elsewhere'.
        title: 'selectTake refuses to write against a diverged document',
        actionType: 'selectTake',
        divergedAction: {
            type: 'selectTake',
            payload: { trackId: 'track-live', takeId: 'take-live', expectedSelectedTakeId: 'take-elsewhere' },
        },
    },
    {
        // Live track gain is the model default (0.8, `models/Track.ts`); the
        // guard expects 0.5. If that default ever moved to 0.5 the divergence
        // would vanish and this row would red — the reliance is pinned.
        title: 'setTrackGain refuses to write against a diverged document',
        actionType: 'setTrackGain',
        divergedAction: { type: 'setTrackGain', payload: { trackId: 'track-live', gain: 0.5, expectedGain: 0.5 } },
    },
    {
        // Live Yeast processor 'yeast-live' carries gate 0.8; the guard expects 0.5.
        title: 'setYeastProcessorParam refuses to write against a diverged document',
        actionType: 'setYeastProcessorParam',
        divergedAction: {
            type: 'setYeastProcessorParam',
            payload: { processorId: 'yeast-live', paramId: 'gate', value: 0.4, expectedValue: 0.5 },
        },
    },
    {
        // Live Yeast arpeggiator decodes to the default 8-step pattern; the
        // guard expects an edited single-step pattern.
        title: 'setYeastArpPattern refuses to write against a diverged document',
        actionType: 'setYeastArpPattern',
        divergedAction: {
            type: 'setYeastArpPattern',
            payload: {
                processorId: 'yeast-arp',
                steps: [
                    {
                        active: true,
                        stepType: 'note',
                        noteSelector: { type: 'next' },
                        velocity: 64,
                        velocityOverride: true,
                        gateMul: 1,
                        octaveOffset: 0,
                        semitoneOffset: 0,
                        probability: 1,
                        ratchet: 1,
                    },
                ],
                expectedSteps: [
                    {
                        active: true,
                        stepType: 'note',
                        noteSelector: { type: 'next' },
                        velocity: 99,
                        velocityOverride: true,
                        gateMul: 1,
                        octaveOffset: 0,
                        semitoneOffset: 0,
                        probability: 1,
                        ratchet: 1,
                    },
                ],
            },
        },
    },
    {
        // Live Yeast processor 'yeast-live' is bypassed=false; the guard expects true.
        title: 'setYeastProcessorBypass refuses to write against a diverged document',
        actionType: 'setYeastProcessorBypass',
        divergedAction: {
            type: 'setYeastProcessorBypass',
            payload: { processorId: 'yeast-live', bypassed: false, expectedBypassed: true },
        },
    },
    {
        // The restore leg refuses when the processor is no longer absent.
        title: 'addYeastProcessor refuses a restore over a present processor',
        actionType: 'addYeastProcessor',
        divergedAction: {
            type: 'addYeastProcessor',
            payload: {
                processorId: 'yeast-live',
                type: 'filter',
                name: 'Filter',
                restore: {
                    processor: {
                        id: 'yeast-live',
                        type: 'filter',
                        name: 'Filter',
                        bypassed: false,
                        params: { gate: 0.8 },
                    },
                    atIndex: 0,
                },
            },
        },
    },
    {
        // Live processor 'yeast-live' was edited since the snapshot (name differs).
        title: 'removeYeastProcessor refuses to write against a diverged processor',
        actionType: 'removeYeastProcessor',
        divergedAction: {
            type: 'removeYeastProcessor',
            payload: {
                processorId: 'yeast-live',
                expectedProcessor: {
                    id: 'yeast-live',
                    type: 'filter',
                    name: 'Renamed elsewhere',
                    bypassed: false,
                    params: { gate: 0.8 },
                },
                expectedIndex: 0,
            },
        },
    },
    {
        // Live rack order is ['yeast-live', 'yeast-arp']; the guard expects a
        // sequence that no longer matches.
        title: 'reorderYeastProcessor refuses to write against a diverged rack order',
        actionType: 'reorderYeastProcessor',
        divergedAction: {
            type: 'reorderYeastProcessor',
            payload: { processorId: 'yeast-live', toIndex: 1, expectedOrder: ['yeast-arp', 'yeast-live'] },
        },
    },
    {
        title: 'editTempoMap refuses an admitted edit after its captured row diverges',
        actionType: 'editTempoMap',
        createDivergedAction: () => createDivergedTempoMapAction('editTempoMap'),
    },
    {
        title: 'restoreTempoMapEdit refuses a captured inverse after its row diverges',
        actionType: 'restoreTempoMapEdit',
        createDivergedAction: () => createDivergedTempoMapAction('restoreTempoMapEdit'),
    },
    {
        title: 'restoreReversedClip refuses an undo onto a clip that no longer holds the reversed buffer',
        actionType: 'restoreReversedClip',
        divergedAction: {
            type: 'restoreReversedClip',
            payload: {
                clipId: 'clip-live',
                expectedAudioBufferId: 'reversed-not-held',
                audioBufferId: 'buffer-before',
                name: 'Live clip',
            },
        },
    },
    {
        title: 'restoreTimeSignatureChanges refuses a restore over a meter list edited since',
        actionType: 'restoreTimeSignatureChanges',
        divergedAction: {
            type: 'restoreTimeSignatureChanges',
            payload: {
                expected: [{ id: 'ts-expected', beat: 16, numerator: 3, denominator: 4 }],
                replacement: [],
            },
        },
    },
    {
        title: 'moveMarker refuses to write against a diverged marker beat',
        actionType: 'moveMarker',
        divergedAction: {
            type: 'moveMarker',
            payload: { markerId: 'marker-live', beat: 4, expectedBeat: 12 },
        },
        verifyRefusalNonEffects: () => {
            expect(markerStore.value?.markers).toEqual([
                { id: 'marker-live', beat: 8, name: 'Live marker', color: '#ff0000' },
            ]);
        },
    },
    {
        title: 'moveSection refuses to write against a diverged section startBeat',
        actionType: 'moveSection',
        divergedAction: {
            type: 'moveSection',
            payload: { sectionId: 'section-live', startBeat: 4, expectedStartBeat: 12 },
        },
        verifyRefusalNonEffects: () => {
            expect(markerStore.value?.sections).toEqual([
                { id: 'section-live', startBeat: 0, endBeat: 16, name: 'Live section', color: '#00ff00' },
            ]);
        },
    },
    {
        title: 'restoreSectionBeats refuses to write against a diverged section span',
        actionType: 'restoreSectionBeats',
        divergedAction: {
            type: 'restoreSectionBeats',
            payload: {
                sections: [
                    {
                        sectionId: 'section-live',
                        startBeat: 4,
                        endBeat: 12,
                        index: 0,
                        expectedStartBeat: 0,
                        expectedEndBeat: 20,
                    },
                ],
            },
        },
        verifyRefusalNonEffects: () => {
            expect(markerStore.value?.sections).toEqual([
                { id: 'section-live', startBeat: 0, endBeat: 16, name: 'Live section', color: '#00ff00' },
            ]);
        },
    },
    {
        title: 'restoreTimeOperationState refuses a restore plan the live project no longer matches',
        actionType: 'restoreTimeOperationState',
        createDivergedAction: () => {
            setTimeOperationDependencies({
                savedRestorePlanValidators: {
                    automation: isValidAutomationTimeStateRestorePlan,
                    midi: isValidMidiTimeStateRestorePlan,
                    timelineMap: isValidTimelineMapStateRestorePlan,
                },
                prepareAutomationTimeOperation,
                prepareAutomationTimeStateRestore,
                prepareMidiGlobalTimeTransaction,
                prepareMidiTimeStateRestore,
                prepareTimelineMapTimeOperation,
                prepareTimelineMapStateRestore,
            });
            return { type: 'restoreTimeOperationState', payload: { plan: { version: 1 } } };
        },
    },
    {
        title: 'setTrackVca conflicts when expectedVcaTrackId diverges from the live track assignment',
        actionType: 'setTrackVca',
        createDivergedAction: () => {
            const state = trackStore.value ?? defaultTrackState;
            setTrackStoreState({
                ...state,
                tracks: [...state.tracks, createTrack({ id: 'vca-live', name: 'VCA 1', kind: 'vca' })],
            });
            return {
                type: 'setTrackVca',
                payload: {
                    trackId: 'track-live',
                    vcaTrackId: 'vca-live',
                    expectedVcaTrackId: 'vca-stale',
                },
            };
        },
    },
    ...AI_AND_VERSIONING_CONFLICT_FIXTURES,
    ...ALTERNATIVE_PATTERN_STRETCH_RECORDING_CONFLICT_FIXTURES,
    ...CLIP_PROCESSING_CONFLICT_FIXTURES,
    ...AUTOMATION_CONFLICT_FIXTURES,
    ...BATCH_FEATURE_CONFLICT_FIXTURES,
    ...CLIP_LIFECYCLE_CONFLICT_FIXTURES,
    ...DEVICE_PRESET_TEMPLATE_CONFLICT_FIXTURES,
    {
        title: 'applyMixerSnapshot refuses a replay after a matched track changes',
        actionType: 'applyMixerSnapshot',
        divergedAction: {
            type: 'applyMixerSnapshot',
            payload: {
                kind: 'replay',
                expected: [{ trackId: 'track-live', gain: 0.4, pan: 0, muted: false, soloed: false }],
                replacement: [{ trackId: 'track-live', gain: 0.6, pan: 0, muted: true, soloed: false }],
            },
        },
        reason: 'Mixer channels changed after the snapshot was recalled',
        verifyRefusalNonEffects: () => expect(getAllTracks().find(({ id }) => id === 'track-live')?.gain).toBe(0.8),
    },
    ...TRACK_STATE_FREEZE_CONFLICT_FIXTURES,
    ...MARKER_SCRATCH_PAD_CONFLICT_FIXTURES,
    ...MIDI_CONFLICT_FIXTURES,
    createMidiFxConflictFixture('addMidiFx'),
    createMidiFxConflictFixture('removeMidiFx'),
    createMidiFxConflictFixture('bypassMidiFx'),
    createMidiFxConflictFixture('updateMidiFxParam'),
    ...SLICE_1_CONFLICT_FIXTURES,
    ...TRACK_LIFECYCLE_ROUTING_CONFLICT_FIXTURES,
    ...TRANSPORT_CONFLICT_FIXTURES,
    {
        title: 'setClipGain refuses to write against a diverged expectedGain',
        actionType: 'setClipGain',
        divergedAction: { type: 'setClipGain', payload: { clipId: 'clip-live', gain: 0.5, expectedGain: 0.25 } },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.gain).toBe(1);
        },
    },
    {
        title: 'renameClip refuses to write against a diverged expectedName',
        actionType: 'renameClip',
        divergedAction: {
            type: 'renameClip',
            payload: { clipId: 'clip-live', name: 'Renamed', expectedName: 'Stale clip' },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.name).toBe('Live clip');
        },
    },
    {
        title: 'muteClip refuses to write against a diverged expectedMuted',
        actionType: 'muteClip',
        divergedAction: { type: 'muteClip', payload: { clipId: 'clip-live', muted: false, expectedMuted: true } },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.muted).toBe(false);
        },
    },
    {
        title: 'lockClip refuses to write against a diverged expectedLocked',
        actionType: 'lockClip',
        divergedAction: { type: 'lockClip', payload: { clipId: 'clip-live', locked: false, expectedLocked: true } },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.locked).toBe(false);
        },
    },
    {
        title: 'nudgeClip refuses to write against a diverged expectedPlacement',
        actionType: 'nudgeClip',
        divergedAction: {
            type: 'nudgeClip',
            payload: {
                clipId: 'clip-live',
                beats: 2,
                expectedPlacement: { startBeat: 4, endBeat: 12 },
                placement: { startBeat: 6, endBeat: 14 },
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')).toMatchObject({
                startBeat: 0,
                endBeat: 8,
            });
        },
    },
    {
        title: 'trimClipEnd refuses to write against a diverged expectedEndBeat',
        actionType: 'trimClipEnd',
        divergedAction: {
            type: 'trimClipEnd',
            payload: { clipId: 'clip-live', newEndBeat: 4, expectedEndBeat: 6 },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.endBeat).toBe(8);
        },
    },
    {
        title: 'restoreClipPlacement refuses to write against a diverged placement',
        actionType: 'restoreClipPlacement',
        divergedAction: {
            type: 'restoreClipPlacement',
            payload: {
                clipId: 'clip-live',
                expected: { trackId: 'track-live', startBeat: 4, endBeat: 12, automationLanes: [] },
                replacement: { trackId: 'track-live', startBeat: 0, endBeat: 8, automationLanes: [] },
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')).toMatchObject({
                trackId: 'track-live',
                startBeat: 0,
                endBeat: 8,
            });
        },
    },
    {
        title: 'restoreClipLoop refuses to write against a diverged loop state',
        actionType: 'restoreClipLoop',
        divergedAction: {
            type: 'restoreClipLoop',
            payload: {
                clipId: 'clip-live',
                expected: { present: true, enabled: true },
                replacement: { present: false, enabled: false },
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.loopEnabled).toBeUndefined();
        },
    },
    {
        title: 'restoreClipLoopLength refuses to write against a diverged loopLength',
        actionType: 'restoreClipLoopLength',
        divergedAction: {
            type: 'restoreClipLoopLength',
            payload: {
                clipId: 'clip-live',
                expected: { present: true, value: 4 },
                replacement: { present: true, value: 2 },
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')?.loopLength).toBeUndefined();
        },
    },
    {
        title: 'restoreClipMoves refuses to write against diverged expectedPlacements',
        actionType: 'restoreClipMoves',
        divergedAction: {
            type: 'restoreClipMoves',
            payload: {
                movedClips: [{ clipId: 'clip-live', trackId: 'track-live', startBeat: 2 }],
                neighborShifts: [],
                expectedPlacements: [{ clipId: 'clip-live', trackId: 'track-live', startBeat: 4, endBeat: 12 }],
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')).toMatchObject({
                trackId: 'track-live',
                startBeat: 0,
                endBeat: 8,
            });
        },
    },
    {
        title: 'discardDrawnClip refuses to write against diverged expectedPlacements',
        actionType: 'discardDrawnClip',
        divergedAction: {
            type: 'discardDrawnClip',
            payload: {
                clipId: 'clip-live',
                trackId: 'track-live',
                ripplePlan: null,
                expectedPlacements: [{ clipId: 'clip-live', trackId: 'track-live', startBeat: 4, endBeat: 12 }],
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.clips.find((c) => c.id === 'clip-live')).toMatchObject({
                trackId: 'track-live',
                startBeat: 0,
                endBeat: 8,
            });
        },
    },
    (() => {
        const seededEnvelope = {
            clipId: 'clip-live',
            enabled: true,
            points: [{ id: 'p-live', beatOffset: 0, gainDb: -3 }],
        };
        let previousEnvelopes: typeof gainEnvelopeStore.value = null;
        return {
            title: 'setClipGainEnvelope refuses to write against a diverged expectedEnvelope',
            actionType: 'setClipGainEnvelope',
            createDivergedAction: () => {
                previousEnvelopes = structuredClone(gainEnvelopeStore.value);
                gainEnvelopeStore.set({ envelopes: { 'clip-live': structuredClone(seededEnvelope) } });
                return {
                    type: 'setClipGainEnvelope',
                    payload: {
                        clipId: 'clip-live',
                        envelope: null,
                        expectedEnvelope: {
                            clipId: 'clip-live',
                            enabled: false,
                            points: [{ id: 'p-stale', beatOffset: 0, gainDb: -9 }],
                        },
                    },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(gainEnvelopeStore.value?.envelopes['clip-live']).toEqual(seededEnvelope);
            },
            cleanup: () => {
                gainEnvelopeStore.set(previousEnvelopes ?? { envelopes: {} });
                previousEnvelopes = null;
            },
        };
    })(),
    (() => {
        const seededEnvelope = {
            clipId: 'clip-live',
            enabled: true,
            points: [
                { id: 'p1', beatOffset: 0, gainDb: 0 },
                { id: 'p2', beatOffset: 2, gainDb: -3 },
            ],
        };
        let previousEnvelopes: typeof gainEnvelopeStore.value = null;
        return {
            title: 'removeGainEnvelopePoint refuses to write against a diverged expectedPoint',
            actionType: 'removeGainEnvelopePoint',
            createDivergedAction: () => {
                previousEnvelopes = structuredClone(gainEnvelopeStore.value);
                gainEnvelopeStore.set({ envelopes: { 'clip-live': structuredClone(seededEnvelope) } });
                return {
                    type: 'removeGainEnvelopePoint',
                    payload: {
                        clipId: 'clip-live',
                        pointId: 'p2',
                        expectedPoint: { id: 'p2', beatOffset: 2, gainDb: -9 },
                    },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(gainEnvelopeStore.value?.envelopes['clip-live']).toEqual(seededEnvelope);
            },
            cleanup: () => {
                gainEnvelopeStore.set(previousEnvelopes ?? { envelopes: {} });
                previousEnvelopes = null;
            },
        };
    })(),
    (() => {
        const seededEnvelope = {
            clipId: 'clip-live',
            enabled: true,
            points: [{ id: 'p1', beatOffset: 0, gainDb: 0 }],
        };
        let previousEnvelopes: typeof gainEnvelopeStore.value = null;
        return {
            title: 'toggleClipGainEnvelope refuses to write against a diverged expectedEnabled',
            actionType: 'toggleClipGainEnvelope',
            createDivergedAction: () => {
                previousEnvelopes = structuredClone(gainEnvelopeStore.value);
                gainEnvelopeStore.set({ envelopes: { 'clip-live': structuredClone(seededEnvelope) } });
                return {
                    type: 'toggleClipGainEnvelope',
                    payload: { clipId: 'clip-live', expectedEnabled: false },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(gainEnvelopeStore.value?.envelopes['clip-live']).toEqual(seededEnvelope);
            },
            cleanup: () => {
                gainEnvelopeStore.set(previousEnvelopes ?? { envelopes: {} });
                previousEnvelopes = null;
            },
        };
    })(),
    {
        title: 'addDevice refuses to write against diverged expectedDeviceIds',
        actionType: 'addDevice',
        divergedAction: {
            type: 'addDevice',
            payload: { trackId: 'track-live', deviceType: 'gluten', expectedDeviceIds: ['stale-device'] },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
        },
    },
    (() => {
        const seededDevice = {
            id: 'device-live',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: { threshold: -12 },
        };
        return {
            title: 'removeDevice refuses to write against diverged expectedDeviceIds',
            actionType: 'removeDevice',
            createDivergedAction: () => {
                const state = trackStore.value!;
                setTrackStoreState({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-live' ? { ...track, devices: [seededDevice] } : track
                    ),
                });
                return {
                    type: 'removeDevice',
                    payload: {
                        deviceId: 'device-live',
                        expectedTrackId: 'track-live',
                        expectedDeviceIds: ['other-device', 'device-live'],
                    },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(trackStore.value?.tracks[0]?.devices).toEqual([seededDevice]);
            },
        };
    })(),
    {
        title: 'restoreDevice refuses to write against diverged expectedDeviceIds',
        actionType: 'restoreDevice',
        divergedAction: {
            type: 'restoreDevice',
            payload: {
                trackId: 'track-live',
                deviceSnapshot: {
                    id: 'device-live',
                    name: 'Gluten',
                    type: 'gluten',
                    bypassed: false,
                    parameterValues: {},
                },
                deviceIndex: 0,
                expectedDeviceIds: ['peer-device'],
            },
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.devices).toEqual([]);
        },
    },
    (() => {
        const seededDevice = {
            id: 'device-live',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: { threshold: -12 },
        };
        return {
            title: 'setDeviceParameter refuses to write against a diverged expectedValue',
            actionType: 'setDeviceParameter',
            createDivergedAction: () => {
                const state = trackStore.value!;
                setTrackStoreState({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-live' ? { ...track, devices: [seededDevice] } : track
                    ),
                });
                return {
                    type: 'setDeviceParameter',
                    payload: {
                        deviceId: 'device-live',
                        paramId: 'threshold',
                        value: -18,
                        expectedTrackId: 'track-live',
                        expectedDeviceType: 'gluten',
                        expectedDeviceIds: ['device-live'],
                        expectedValue: -6,
                        expectedValuePresent: true,
                    },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(trackStore.value?.tracks[0]?.devices).toEqual([seededDevice]);
            },
        };
    })(),
    (() => {
        const seededDevice = {
            id: 'device-live',
            name: 'Gluten',
            type: 'gluten',
            bypassed: false,
            parameterValues: { threshold: -12 },
        };
        return {
            title: 'bypassDevice refuses to write against a diverged expectedBypassed',
            actionType: 'bypassDevice',
            createDivergedAction: () => {
                const state = trackStore.value!;
                setTrackStoreState({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'track-live' ? { ...track, devices: [seededDevice] } : track
                    ),
                });
                return {
                    type: 'bypassDevice',
                    payload: { deviceId: 'device-live', bypassed: false, expectedBypassed: true },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(trackStore.value?.tracks[0]?.devices).toEqual([seededDevice]);
            },
        };
    })(),
    (() => {
        let initialColor = '';
        return {
            title: 'setTrackColor refuses to write against a diverged expectedColor',
            actionType: 'setTrackColor',
            createDivergedAction: () => {
                initialColor = trackStore.value?.tracks[0]?.color ?? '';
                expect(initialColor).not.toBe('#010203');
                return {
                    type: 'setTrackColor',
                    payload: { trackId: 'track-live', color: '#123456', expectedColor: '#010203' },
                };
            },
            verifyRefusalNonEffects: () => {
                expect(trackStore.value?.tracks[0]?.color).toBe(initialColor);
            },
        };
    })(),
    {
        title: 'setTrackPan refuses to write against a diverged expectedPan',
        actionType: 'setTrackPan',
        divergedAction: { type: 'setTrackPan', payload: { trackId: 'track-live', pan: -10, expectedPan: 25 } },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value?.tracks[0]?.pan).toBe(0);
        },
    },
];

/** Every action type a fixture proves — the one legal flagged set. */
const FIXTURE_PROVEN_ACTION_TYPES = [...new Set(CONFLICT_CAPABLE_FIXTURES.map((fixture) => fixture.actionType))].sort();

/** The live project state every divergence guard above is checked against. */
function seedLiveProjectState(): void {
    transportStore.set({ ...defaultTransportState, loopStart: 0, loopEnd: 8, isLooping: true });
    markerStore.set({
        markers: [{ id: 'marker-live', beat: 8, name: 'Live marker', color: '#ff0000' }],
        sections: [{ id: 'section-live', startBeat: 0, endBeat: 16, name: 'Live section', color: '#00ff00' }],
    });
    setTrackStoreState({
        ...defaultTrackState,
        // No `gain` here: `CreateTrackInput` does not take one, so the track is
        // seeded with the model's default gain (0.8) that the setTrackGain
        // fixture's `expectedGain` deliberately mismatches.
        tracks: [createTrack({ id: 'track-live', name: 'Live', kind: 'audio' })],
    });
    const clip = addClip({
        id: 'clip-live',
        trackId: 'track-live',
        startBeat: 0,
        endBeat: 8,
        name: 'Live clip',
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
    });
    if (clip === null) {
        throw new Error('Expected live clip fixture');
    }
    const midiClip = addClip({
        id: 'clip-midi',
        trackId: 'track-live',
        startBeat: 0,
        endBeat: 8,
        name: 'MIDI clip',
        type: 'midi',
    });
    if (midiClip === null) {
        throw new Error('Expected live MIDI clip fixture');
    }
    takeLaneStore.set({
        lanes: [
            {
                id: 'lane-live',
                trackId: 'track-comp',
                takes: [
                    { id: 'take-a', clipId: 'clip-a', name: 'A', startBeat: 0, endBeat: 8, selected: true },
                    { id: 'take-b', clipId: 'clip-b', name: 'B', startBeat: 0, endBeat: 8, selected: false },
                ],
                activeCompRegions: [{ startBeat: 0, endBeat: 8, takeId: 'take-a' }],
            },
            {
                id: 'take-lane-live',
                trackId: 'track-live',
                takes: [
                    {
                        id: 'take-live',
                        clipId: 'clip-live',
                        name: 'Live take',
                        startBeat: 0,
                        endBeat: 8,
                        selected: true,
                    },
                ],
                activeCompRegions: [],
            },
        ],
    });
    automationStore.set({
        lanes: [
            {
                id: 'automation-follower',
                trackId: 'track-live',
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [{ id: 'automation-point', beat: 4, value: 0.4, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                linkedLaneId: 'automation-source',
                minValue: 0,
                maxValue: 1,
            },
            {
                id: 'automation-pan',
                trackId: 'track-live',
                parameterId: 'pan',
                parameterName: 'Pan',
                points: [
                    { id: 'pan-start', beat: 0, value: -1, curve: 'exponential', tension: 0 },
                    { id: 'pan-end', beat: 8, value: 1, curve: 'linear', tension: 0 },
                ],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: -1,
                maxValue: 1,
            },
        ],
    });
}

/** The live Yeast rack the divergence guards above are checked against. */
type YeastRootDocument = { yeast?: unknown };

function seedLiveYeastRack(): void {
    let document: Doc<YeastRootDocument> = from({});
    configureAutomergeStoragePort({
        getDoc: () => document,
        getSemanticMessage: () => undefined,
        hasDoc: () => true,
        mutateDoc: ({ changeFn }) => {
            document = change(document, (draft) => changeFn(draft as unknown as Record<string, unknown>));
        },
    });
    yeastStore.hydrate();
    setActiveYeastDevice('device-registry');
    yeastStore.set({
        processors: [
            { id: 'yeast-live', type: 'filter', name: 'Filter', bypassed: false, params: { gate: 0.8 } },
            { id: 'yeast-arp', type: 'arpeggiator', name: 'Arp', bypassed: false, params: {} },
        ],
        uiLevel: 3,
    });
}

function resetLiveYeastRack(): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    setActiveYeastDevice(null);
}

describe('canReportConflict handler registry honesty (#2881)', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        clearHandlerRegistry();
        for (const handlerMap of getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })) {
            registerHandlerMap(handlerMap);
        }
        seedLiveProjectState();
        seedLiveYeastRack();
    });

    afterEach(() => {
        removeCrdtDoc('root');
        resetLiveYeastRack();
        if (midiPreviousLanes) {
            takeLaneStore.set(midiPreviousLanes);
            flushAutomergeStorageWrites();
            midiPreviousLanes = null;
        }
        automationStore.set({ lanes: [] });
        markerStore.set({ markers: [], sections: [] });
        clearHandlerRegistry();
    });

    it('flags exactly the fixture-proven set of conflict-capable handlers across the whole production registry', () => {
        const flagged = Object.entries(getHandlerMap())
            .filter(([, handler]) => handler?.canReportConflict === true)
            .map(([actionType]) => actionType)
            .sort();

        // The expectation is the fixture array itself: adding a flag anywhere
        // in the production registry reds here until a diverged fixture proves
        // it can refuse (#2881). Shrinking the fixtures means the gate wedges
        // more than the set they name.
        expect(flagged).toEqual(FIXTURE_PROVEN_ACTION_TYPES);
    });

    it('declares live Loop Station edits unsupported for isolated project preview', () => {
        expect(getAppActionPreviewExecution('editLoopStationSlot')).toBe('unsupported-external');
    });
    it.each(CONFLICT_CAPABLE_FIXTURES)(
        '$title',
        async ({
            actionType,
            divergedAction,
            createDivergedAction,
            reason,
            reported,
            verifyRefusalNonEffects,
            cleanup,
        }) => {
            try {
                const action = createDivergedAction ? await createDivergedAction() : divergedAction;
                if (!action) {
                    throw new Error(`Expected a diverged action for ${actionType}`);
                }
                const handler = getCommandHandler(action);

                expect(action.type).toBe(actionType);
                expect(handler?.canReportConflict).toBe(true);
                const expected = reason === undefined ? { status: 'conflict' } : { status: 'conflict', reason };
                expect(await handler?.execute(action)).toEqual(
                    reported === true ? { ...expected, reported: true } : expected
                );
                verifyRefusalNonEffects?.();
            } finally {
                cleanup?.();
            }
        }
    );
});
