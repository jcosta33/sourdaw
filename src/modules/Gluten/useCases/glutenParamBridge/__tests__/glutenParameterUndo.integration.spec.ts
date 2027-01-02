import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    captureAutomergeStorageTransactionScope,
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoNavigationStore,
    undoStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { DEFAULT_PATCH, type GlutenPatch } from '../../../models/GlutenPatch';
import { getGlutenState, glutenStore } from '../../../stores/glutenStore';
import { clearGlutenDevicePreviews } from '../../clearGlutenDevicePreviews';
import { glutenParameterPersistencePort } from '../../glutenParameterPersistencePort';
import { resetGlutenForProject } from '../../resetGlutenForProject';
import { glutenPreviewLedger } from '../glutenParamPreviewLedger';
import { hydrateGlutenPatchFromProject } from '../hydrateGlutenPatchFromProject';
import { loadGlutenPatchWithAudio } from '../loadGlutenPatchWithAudio';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

/**
 * The load-bearing guard for device-parameter undo, stated as the user states
 * it: turn a Gluten knob, press undo, and the knob is where it was.
 *
 * The observable is `Device.parameterValues` in `trackStore` — project truth —
 * after `undo()` has actually run, not that a handler was called and not that
 * some entry appeared in a list. Everything below `setGlutenParamWithAudio` is
 * the real thing: the real Arrangement handler map, the real `executeAppAction`,
 * a real Automerge document, the real undo stack.
 *
 * Only `updateDeviceParam` is stubbed as the engineWrites recorder, because it
 * addresses a live AudioContext that does not exist under Vitest. Stubbing it is
 * also what lets the drag guard count engine writes and prove the transient half
 * still reaches audio. The other listed AudioEngine keys are unread graph-coverage
 * stubs (`vi.fn()` and `AudioEngineToken: {}`), not live barrel exports.
 */

const engineWrites: { trackId: string; deviceId: string; paramId: string; value: number }[] = [];

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        captureLiveClapAuxReturnRemoval: vi.fn(() => null),
        clearParkedNativeClapAuxReturn: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        updateDeviceParam: (trackId: string, deviceId: string, paramId: string, value: number) => {
            engineWrites.push({ trackId, deviceId, paramId, value });
        },
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        ensureBusStrip: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getAudioContext: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getEngineState: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeSend: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        wireSidechainRoute: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const DEVICE_ID = 'gluten-1';
const TRACK_ID = 'bus-1';
const repairRequired = {
    audioGraphValid: false,
    detectedRevision: 'revision-1',
    inspectionAvailable: true,
    projectInvariantsValid: false,
    rawProjectRetained: true,
    repairCandidates: [],
    status: 'repair-required',
} as const;

/**
 * Built here rather than imported from Arrangement's `TrackDummy`: a spec in
 * another module may only reach Arrangement through its contract barrels, and
 * `__tests__/` is not one (`deps:validate`, `cross-module-index-only`).
 */
function glutenBus(parameterValues: Record<string, number>): Track {
    return {
        id: TRACK_ID,
        name: 'Drum Bus',
        kind: 'bus',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [{ id: DEVICE_ID, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues }],
        sends: [],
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
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function storedParam(paramId: string): number | undefined {
    return trackStore.value?.tracks
        .find((track) => track.id === TRACK_ID)
        ?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues[paramId];
}

function storedThreshold(): number | undefined {
    return storedParam('threshold');
}

function undoDepth(): number {
    return undoStore.value?.past.length ?? 0;
}

function currentNavigationRevision(): number {
    return undoNavigationStore.value?.revision ?? 0;
}

function lastEngineWrite(paramId: string): number | undefined {
    return engineWrites.findLast((write) => write.paramId === paramId)?.value;
}

async function flushRafBatch(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

/** Queues a no-op action behind a released commit so its settlement has finished. */
async function settleActions(): Promise<void> {
    await executeAppAction({
        type: 'setDeviceParameter',
        payload: { deviceId: DEVICE_ID, paramId: 'attack', value: 10, deleteParameter: true },
    });
}

function installAbortAfterWriteHandler(abortContexts: (HandlerValidationContext | undefined)[]): void {
    const handlers = getArrangementHandlers();
    const realHandler = handlers.setDeviceParameter;
    const { previewExecution: _previewExecution, ...handlerBase } = realHandler;
    void _previewExecution;
    clearHandlerRegistry();
    registerHandlerMap({
        ...handlers,
        setDeviceParameter: {
            ...handlerBase,
            previewExecution: undefined,
            prepareAbort: (action, context) => {
                abortContexts.push(context);
                return realHandler.prepareAbort?.(action, context) ?? (() => undefined);
            },
            execute: (action, context) => {
                void realHandler.execute(action, context);
                throw new Error('abort after write');
            },
        },
    });
}

describe('Gluten parameter changes are undoable', () => {
    beforeEach(() => {
        resetGlutenForProject();
        engineWrites.length = 0;
        glutenParameterPersistencePort.configure(persistBridgedDeviceParameter);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('gluten parameter undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });

        // Deliberately not the descriptor default of -18. A guard that starts at
        // the default cannot tell "restored the previous value" from "fell back
        // to the default".
        const bus = glutenBus({ threshold: -24, ratio: 4 });
        trackStore.set({ tracks: [bus], selectedTrackId: TRACK_ID, ghostClips: [] });
        glutenStore.set({});
    });

    afterEach(() => {
        resetGlutenForProject();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        glutenStore.set({});
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
    });

    it('restores the previous parameter value after undo', async () => {
        expect(storedThreshold()).toBe(-24);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
        });

        await undo();

        expect(storedThreshold()).toBe(-24);
    });

    it('spends exactly one undo entry on a drag, whatever it passes through on the way', async () => {
        const before = undoDepth();

        // A sweep from -24 to -9. Interior points, not just the endpoints: a
        // guard that only drives the last value cannot tell a coalesced gesture
        // from a reshaped one.
        for (const intermediate of [-22, -19.5, -17, -14.5, -12, -10.5]) {
            setGlutenParamWithAudio(DEVICE_ID, 'threshold', intermediate, true);
            await flushRafBatch();
        }

        // Every interior value reached the engine, so the compressor moved under
        // the user's thumb...
        expect(engineWrites.map((write) => write.value)).toEqual([-22, -19.5, -17, -14.5, -12, -10.5]);
        // ...and none of them reached project truth or the undo stack.
        expect(storedThreshold()).toBe(-24);
        expect(undoDepth()).toBe(before);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
        });

        expect(undoDepth()).toBe(before + 1);

        await undo();

        expect(storedThreshold()).toBe(-24);
        expect(undoDepth()).toBe(before);
    });

    it.each([false, true])(
        'restores the saved threshold on release with queued return preview: %s',
        async (queueReturnPreview) => {
            const saved = storedThreshold();
            const before = undoDepth();
            expect(saved).toBe(-24);

            setGlutenParamWithAudio(DEVICE_ID, 'threshold', -30, true);
            await flushRafBatch();
            expect(engineWrites).toEqual([
                { trackId: TRACK_ID, deviceId: DEVICE_ID, paramId: 'threshold', value: -30 },
            ]);

            if (queueReturnPreview) {
                setGlutenParamWithAudio(DEVICE_ID, 'threshold', -24, true);
            }
            setGlutenParamWithAudio(DEVICE_ID, 'threshold', -24);
            await flushRafBatch();

            expect(storedThreshold()).toBe(saved);
            expect(undoDepth()).toBe(before);
            expect(engineWrites).toEqual([
                { trackId: TRACK_ID, deviceId: DEVICE_ID, paramId: 'threshold', value: -30 },
                { trackId: TRACK_ID, deviceId: DEVICE_ID, paramId: 'threshold', value: -24 },
            ]);
        }
    );

    it('gives two parameters two entries, so undo unwinds them one at a time', async () => {
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
        });
        setGlutenParamWithAudio(DEVICE_ID, 'ratio', 8);
        await vi.waitFor(() => {
            expect(
                trackStore.value?.tracks
                    .find((track) => track.id === TRACK_ID)
                    ?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues.ratio
            ).toBe(8);
        });

        await undo();

        expect(
            trackStore.value?.tracks
                .find((track) => track.id === TRACK_ID)
                ?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues.ratio
        ).toBe(4);
        expect(storedThreshold()).toBe(-9);

        await undo();

        expect(storedThreshold()).toBe(-24);
    });

    it('clamps the committed value to the declared range before it reaches history', async () => {
        // `threshold` is declared -60..0 (GlutenDescriptor.ts:19). The commit
        // goes through `setDeviceParameter`, which is where the range is held.
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', 42);
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(0);
        });

        await undo();

        expect(storedThreshold()).toBe(-24);
    });

    it('puts the panel and the engine back when the project refuses a released threshold', async () => {
        const before = undoDepth();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        expect(engineWrites.at(-1)).toEqual({
            trackId: TRACK_ID,
            deviceId: DEVICE_ID,
            paramId: 'threshold',
            value: -9,
        });

        agentProjectRepairStateStore.set(repairRequired);
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);

        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
            expect(engineWrites.at(-1)?.value).toBe(-24);
        });
        expect(storedThreshold()).toBe(-24);
        expect(undoDepth()).toBe(before);
    });

    it('puts Amount, Threshold and Ratio back when the project refuses a released Amount', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -33, ratio: 6.8 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const before = undoDepth();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        await flushRafBatch();

        agentProjectRepairStateStore.set(repairRequired);
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);

        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-33);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(6.8);
            expect(engineWrites.slice(-3).map(({ paramId, value }) => [paramId, value])).toEqual([
                ['amount', 80],
                ['threshold', -33],
                ['ratio', 6.8],
            ]);
        });
        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBe(-33);
        expect(storedParam('ratio')).toBe(6.8);
        expect(undoDepth()).toBe(before);
    });

    it('puts derived Threshold and Ratio back when a refused Amount had no saved targets', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const before = undoDepth();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        await flushRafBatch();

        agentProjectRepairStateStore.set(repairRequired);
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);

        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-33);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(6.8);
            expect(engineWrites.slice(-3).map(({ paramId, value }) => [paramId, value])).toEqual([
                ['amount', 80],
                ['threshold', -33],
                ['ratio', 6.8],
            ]);
        });
        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBeUndefined();
        expect(storedParam('ratio')).toBeUndefined();
        expect(undoDepth()).toBe(before);
    });

    it('drops a newer unsaved Threshold preview when undo changes its derived truth', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'amount',
                value: 90,
                expectedDeviceType: 'gluten',
                linkedValues: {
                    threshold: { value: null, expectedValue: null },
                    ratio: { value: null, expectedValue: null },
                },
            },
        });
        expect(storedThreshold()).toBeUndefined();

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
        expect(lastEngineWrite('threshold')).toBe(-9);

        await undo();

        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBeUndefined();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-33);
        expect(lastEngineWrite('threshold')).toBe(-33);
    });

    it('drops a newer unsaved Color preview when undo changes its derived truth', async () => {
        trackStore.set({
            tracks: [glutenBus({ vcaType: 0 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'vcaType',
                value: 2,
                expectedDeviceType: 'gluten',
                linkedValues: { vcaCharacter: { value: null, expectedValue: null } },
            },
        });
        expect(storedParam('vcaCharacter')).toBeUndefined();

        setGlutenParamWithAudio(DEVICE_ID, 'vcaCharacter', 0.02, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.vcaCharacter).toBe(0.02);
        expect(lastEngineWrite('vcaCharacter')).toBe(0.02);

        await undo();

        expect(storedParam('vcaType')).toBe(0);
        expect(storedParam('vcaCharacter')).toBeUndefined();
        expect(getGlutenState(DEVICE_ID).patch.vcaCharacter).toBe(0);
        expect(lastEngineWrite('vcaCharacter')).toBe(0);
    });

    it('keeps a pending direct Threshold commit owned through a newer preview and resting Amount return', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const handlerStarted = Promise.withResolvers<void>();
        const handlerRelease = Promise.withResolvers<void>();
        let delayNext = true;
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (delayNext) {
                        delayNext = false;
                        handlerStarted.resolve();
                        await handlerRelease.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await handlerStarted.promise;
        expect(storedThreshold()).toBe(-12);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);

        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);

        handlerRelease.resolve();
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
            expect(lastEngineWrite('amount')).toBe(80);
            expect(lastEngineWrite('threshold')).toBe(-20);
        });
    });

    it('restores the first Amount truth when the closed return settles first', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const firstStarted = Promise.withResolvers<void>();
        const firstRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'amount' && action.payload.value === 90) {
                        firstStarted.resolve();
                        await firstRelease.promise;
                        return transactionScope(() => realHandler.execute(action, context));
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await firstStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80, true);
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(80);
            expect(lastEngineWrite('amount')).toBe(80);
            expect(lastEngineWrite('threshold')).toBe(-12);
            expect(lastEngineWrite('ratio')).toBe(3);
        });

        firstRelease.resolve();
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(90);
            expect(storedParam('threshold')).toBe(-36.5);
            expect(storedParam('ratio')).toBe(7.4);
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(90);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-36.5);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(7.4);
            expect(lastEngineWrite('amount')).toBe(90);
            expect(lastEngineWrite('threshold')).toBe(-36.5);
            expect(lastEngineWrite('ratio')).toBe(7.4);
        });
    });

    it('restores the first Amount targets when the closed Threshold commit settles first', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const firstStarted = Promise.withResolvers<void>();
        const firstRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'amount' && action.payload.value === 90) {
                        firstStarted.resolve();
                        await firstRelease.promise;
                        return transactionScope(() => realHandler.execute(action, context));
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await firstStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20);
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-20);
        });

        firstRelease.resolve();
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(90);
            expect(storedParam('threshold')).toBe(-36.5);
            expect(storedParam('ratio')).toBe(7.4);
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(90);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-36.5);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(7.4);
            expect(lastEngineWrite('amount')).toBe(90);
            expect(lastEngineWrite('threshold')).toBe(-36.5);
            expect(lastEngineWrite('ratio')).toBe(7.4);
        });
    });

    it("does not treat an upstream Amount commit as Threshold's own pending commit", async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const amountStarted = Promise.withResolvers<void>();
        const amountRelease = Promise.withResolvers<void>();
        const noopActions: string[] = [];
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                isNoop: (action, context) => {
                    noopActions.push(`${action.payload.paramId}:${action.payload.value}`);
                    return realHandler.isNoop?.(action, context) ?? false;
                },
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'amount' && action.payload.value === 90) {
                        amountStarted.resolve();
                        await amountRelease.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await amountStarted.promise;
        noopActions.length = 0;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -12);
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
            expect(lastEngineWrite('threshold')).toBe(-12);
        });
        expect(noopActions).toEqual([]);

        amountRelease.resolve();
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(90);
        });
    });

    it('uses linkedValues pins when a resting Amount release dispatches behind a pending target commit', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const sourceStarted = Promise.withResolvers<void>();
        const sourceGate = Promise.withResolvers<void>();
        const restingStarted = Promise.withResolvers<void>();
        const restingGate = Promise.withResolvers<void>();
        const targetStarted = Promise.withResolvers<void>();
        const targetGate = Promise.withResolvers<void>();
        const restingPayloads: Extract<AppAction, { type: 'setDeviceParameter' }>['payload'][] = [];
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'amount' && action.payload.value === 80) {
                        restingPayloads.push(action.payload);
                        restingStarted.resolve();
                        await restingGate.promise;
                    } else if (action.payload.paramId === 'amount') {
                        sourceStarted.resolve();
                        await sourceGate.promise;
                    } else if (action.payload.paramId === 'threshold') {
                        targetStarted.resolve();
                        await targetGate.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await sourceStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await targetStarted.promise;
        sourceGate.resolve();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);
        await restingStarted.promise;
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(90);
        });
        restingGate.resolve();
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(80);
            expect(storedParam('ratio')).toBe(7.4);
        });

        targetGate.resolve();
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(7.4);
            expect(lastEngineWrite('amount')).toBe(80);
            expect(lastEngineWrite('threshold')).toBe(-9);
            expect(lastEngineWrite('ratio')).toBe(7.4);
        });
        expect(restingPayloads).toHaveLength(1);
        expect(restingPayloads[0]?.expectedDeviceType).toBe('gluten');
        expect(restingPayloads[0]?.linkedValues).toEqual({
            threshold: { value: -12, expectedValue: -12 },
            ratio: { value: 3, expectedValue: 3 },
        });
    });

    it('pins unsaved derived targets when a resting Amount release dispatches behind a live target preview', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const sourceStarted = Promise.withResolvers<void>();
        const sourceGate = Promise.withResolvers<void>();
        const restingStarted = Promise.withResolvers<void>();
        const restingGate = Promise.withResolvers<void>();
        const restingPayloads: Extract<AppAction, { type: 'setDeviceParameter' }>['payload'][] = [];
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'amount' && action.payload.value === 80) {
                        restingPayloads.push(action.payload);
                        restingStarted.resolve();
                        await restingGate.promise;
                    } else if (action.payload.paramId === 'amount') {
                        sourceStarted.resolve();
                        await sourceGate.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await sourceStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        sourceGate.resolve();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);
        await restingStarted.promise;

        expect(restingPayloads).toHaveLength(1);
        expect(restingPayloads[0]?.expectedDeviceType).toBe('gluten');
        expect(restingPayloads[0]?.linkedValues).toEqual({
            threshold: { value: null, expectedValue: null },
            ratio: { value: null, expectedValue: null },
        });

        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(90);
        });
        restingGate.resolve();
        await vi.waitFor(() => {
            expect(storedParam('amount')).toBe(80);
        });
    });

    it('keeps a newer live Threshold preview when a target commit settles before a resting Amount return', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const commitStarted = Promise.withResolvers<void>();
        const commitGate = Promise.withResolvers<void>();
        const before = undoDepth();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        commitStarted.resolve();
                        await commitGate.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await commitStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);

        commitGate.resolve();
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(undoDepth()).toBe(before + 1);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
            expect(lastEngineWrite('threshold')).toBe(-20);
        });
        await flushRafBatch();

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);

        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBe(-9);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
    });

    it('keeps a newer Threshold preview through an unrelated truth change after its commit settles', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const commitStarted = Promise.withResolvers<void>();
        const commitGate = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        commitStarted.resolve();
                        await commitGate.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await commitStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);

        commitGate.resolve();
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(glutenPreviewLedger.hasCommitHolder(DEVICE_ID, 'threshold')).toBe(false);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
            expect(lastEngineWrite('threshold')).toBe(-20);
        });

        setGlutenParamWithAudio(DEVICE_ID, 'ratio', 8);
        await vi.waitFor(() => {
            expect(storedParam('ratio')).toBe(8);
        });

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(storedThreshold()).toBe(-9);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
    });

    it('retires an open preview when forward truth overtakes it across hydration and undo', async () => {
        expect(storedThreshold()).toBe(-24);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'threshold', value: -20 },
        });
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-20);
        });

        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(storedThreshold()).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);

        const ratioBefore = storedParam('ratio');
        setGlutenParamWithAudio(DEVICE_ID, 'ratio', 8);
        await vi.waitFor(() => {
            expect(storedParam('ratio')).toBe(8);
        });

        await undo();

        expect(storedParam('ratio')).toBe(ratioBefore);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(storedThreshold()).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);
    });

    it('keeps loaded style truth in panel, project and engine through an unrelated undo', async () => {
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);

        const punch: GlutenPatch = {
            ...DEFAULT_PATCH,
            style: 'punch',
            topology: 'fet',
            threshold: -20,
            ratio: 8,
            attack: 0.2,
            release: 250,
            autoRelease: false,
            mix: 1,
        };
        loadGlutenPatchWithAudio(DEVICE_ID, punch);
        flushAutomergeStorageWrites();

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(storedThreshold()).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);

        setGlutenParamWithAudio(DEVICE_ID, 'ratio', 5);
        await vi.waitFor(() => {
            expect(storedParam('ratio')).toBe(5);
        });

        await undo();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('ratio')).toBe(8);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(8);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(storedThreshold()).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);
    });

    it('keeps a newer Threshold preview when an older commit lands during an unrelated undo', async () => {
        const depthBeforeRatio = undoDepth();
        setGlutenParamWithAudio(DEVICE_ID, 'ratio', 8);
        await vi.waitFor(() => {
            expect(storedParam('ratio')).toBe(8);
            expect(undoDepth()).toBe(depthBeforeRatio + 1);
        });

        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const thresholdStarted = Promise.withResolvers<void>();
        const thresholdGate = Promise.withResolvers<void>();
        const undoStarted = Promise.withResolvers<void>();
        const undoGate = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        thresholdStarted.resolve();
                        await thresholdGate.promise;
                    } else if (action.payload.paramId === 'ratio' && action.payload.value === 4) {
                        undoStarted.resolve();
                        await undoGate.promise;
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        const depthBeforeOlderCommit = undoDepth();
        const undoPromise = undo();
        await undoStarted.promise;
        expect(undoNavigationStore.value?.active).toBeGreaterThan(0);
        expect(storedThreshold()).toBe(-24);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await thresholdStarted.promise;
        expect(storedThreshold()).toBe(-24);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
        expect(glutenPreviewLedger.hasCommitHolder(DEVICE_ID, 'threshold')).toBe(true);

        thresholdGate.resolve();
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(undoDepth()).toBe(depthBeforeOlderCommit + 1);
        });
        await flushRafBatch();
        expect(undoNavigationStore.value?.active).toBeGreaterThan(0);
        expect(glutenPreviewLedger.hasCommitHolder(DEVICE_ID, 'threshold')).toBe(true);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);

        undoGate.resolve();
        await undoPromise;
        await vi.waitFor(() => {
            expect(storedParam('ratio')).toBe(4);
            expect(glutenPreviewLedger.hasCommitHolder(DEVICE_ID, 'threshold')).toBe(false);
        });

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(storedThreshold()).toBe(-9);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);

        setGlutenParamWithAudio(DEVICE_ID, 'ratio', 8);
        await vi.waitFor(() => {
            expect(storedParam('ratio')).toBe(8);
        });

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(storedThreshold()).toBe(-9);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
    });

    it('keeps a newer Threshold preview when undoing a pinned Amount replay leaves target truth unchanged', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const before = undoDepth();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(undoDepth()).toBe(before + 1);
        });
        await flushRafBatch();

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'amount',
                value: 90,
                expectedDeviceType: 'gluten',
                linkedValues: {
                    threshold: { value: -9, expectedValue: -9 },
                    ratio: { value: 3, expectedValue: 3 },
                },
            },
        });
        expect(storedParam('amount')).toBe(90);
        expect(storedThreshold()).toBe(-9);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);

        const revision = currentNavigationRevision();
        await undo();

        expect(currentNavigationRevision()).toBeGreaterThan(revision);
        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBe(-9);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
    });

    it('keeps a newer Threshold preview when redoing a pinned Amount replay leaves target truth unchanged', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -9, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'amount',
                value: 90,
                expectedDeviceType: 'gluten',
                linkedValues: {
                    threshold: { value: -9, expectedValue: -9 },
                    ratio: { value: 3, expectedValue: 3 },
                },
            },
        });
        expect(storedParam('amount')).toBe(90);
        expect(storedThreshold()).toBe(-9);

        await undo();
        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBe(-9);

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);

        const revision = currentNavigationRevision();
        await redo();

        expect(currentNavigationRevision()).toBeGreaterThan(revision);
        expect(storedParam('amount')).toBe(90);
        expect(storedThreshold()).toBe(-9);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
    });

    it('drops an Amount target frame when undo changes Amount but keeps an explicit saved Threshold', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -9, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'amount',
                value: 90,
                expectedDeviceType: 'gluten',
                linkedValues: {
                    threshold: { value: -9, expectedValue: -9 },
                    ratio: { value: 3, expectedValue: 3 },
                },
            },
        });
        expect(storedParam('amount')).toBe(90);
        expect(storedThreshold()).toBe(-9);

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 20, true);
        await undo();

        expect(storedParam('amount')).toBe(80);
        expect(storedThreshold()).toBe(-9);
        const writesAfterUndo = engineWrites.length;
        await flushRafBatch();

        expect(engineWrites).toHaveLength(writesAfterUndo);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
        expect(lastEngineWrite('threshold')).toBe(-9);
    });

    it.each(['undo', 'redo'] as const)(
        'drops a pending Amount frame when %s changes linked target truth before the frame',
        async (direction) => {
            trackStore.set({
                tracks: [glutenBus({ amount: 50, threshold: -18, ratio: 4 })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
            await vi.waitFor(() => {
                expect(storedParam('amount')).toBe(90);
            });
            if (direction === 'redo') {
                await undo();
            }

            setGlutenParamWithAudio(DEVICE_ID, 'amount', 20, true);
            await (direction === 'undo' ? undo() : redo());

            expect(storedParam('amount')).toBe(direction === 'undo' ? 50 : 90);
            const writesAfterReplay = engineWrites.length;
            await flushRafBatch();

            expect(engineWrites).toHaveLength(writesAfterReplay);
            expect(lastEngineWrite('threshold')).toBe(direction === 'undo' ? -18 : -36.5);
        }
    );

    it('drops previews and pending frames when a project switch reuses a device id', async () => {
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -8, true);

        resetGlutenForProject();
        trackStore.set({
            tracks: [glutenBus({ threshold: -24, ratio: 4 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
        const writesAfterReset = engineWrites.length;
        await flushRafBatch();
        expect(engineWrites).toHaveLength(writesAfterReset);
    });

    it('ignores an old commit settlement after reset reuses the device and sequence', async () => {
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const oldStarted = Promise.withResolvers<void>();
        const oldRelease = Promise.withResolvers<void>();
        let oldReturned = false;
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        oldStarted.resolve();
                        await oldRelease.promise;
                        oldReturned = true;
                        return { status: 'no-write' };
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await oldStarted.promise;
        resetGlutenForProject();
        trackStore.set({
            tracks: [glutenBus({ threshold: -30, ratio: 4 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -12, true);
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
        expect(lastEngineWrite('threshold')).toBe(-12);

        oldRelease.resolve();
        await vi.waitFor(() => {
            expect(oldReturned).toBe(true);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
            expect(lastEngineWrite('threshold')).toBe(-12);
        });
    });

    it('abandons an open gesture when its release is refused', async () => {
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected the Gluten track');
        }
        trackStore.set({ ...trackStore.value!, tracks: [{ ...track, kind: 'vca' }] });

        agentProjectRepairStateStore.set(repairRequired);
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
        expect(lastEngineWrite('threshold')).toBe(-24);

        agentProjectRepairStateStore.set(null);
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
    });

    it('restores truth when a pending commit settles after the track becomes ineligible', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const commitStarted = Promise.withResolvers<void>();
        const commitRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        commitStarted.resolve();
                        await commitRelease.promise;
                        return { status: 'no-write' };
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await commitStarted.promise;
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected the Gluten track');
        }
        trackStore.set({ ...trackStore.value!, tracks: [{ ...track, kind: 'vca' }] });

        commitRelease.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
            expect(lastEngineWrite('threshold')).toBe(-12);
        });
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);
    });

    it('keeps a newer live preview when a pending commit settles after eligibility loss', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const commitStarted = Promise.withResolvers<void>();
        const commitRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        commitStarted.resolve();
                        await commitRelease.promise;
                        return { status: 'no-write' };
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await commitStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected the Gluten track');
        }
        trackStore.set({ ...trackStore.value!, tracks: [{ ...track, kind: 'vca' }] });

        commitRelease.resolve();
        await settleActions();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
    });

    it('keeps a newer unflushed live preview when a pending commit settles after eligibility loss', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const commitStarted = Promise.withResolvers<void>();
        const commitRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    if (action.payload.paramId === 'threshold' && action.payload.value === -9) {
                        commitStarted.resolve();
                        await commitRelease.promise;
                        return { status: 'no-write' };
                    }
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await commitStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected the Gluten track');
        }
        const duplicate = {
            ...track,
            id: 'track-t0',
            devices: [
                {
                    ...track.devices[0]!,
                    parameterValues: { ...track.devices[0]!.parameterValues, threshold: -40, ratio: 6 },
                },
            ],
        };
        trackStore.set({ ...trackStore.value!, tracks: [duplicate, track] });

        commitRelease.resolve();
        await settleActions();
        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
    });

    it('applies a queued rAF preview through its recorded owner after eligibility loss', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected the Gluten track');
        }
        const duplicate = {
            ...track,
            id: 'track-t0',
            devices: [
                {
                    ...track.devices[0]!,
                    parameterValues: { ...track.devices[0]!.parameterValues, threshold: -40, ratio: 6 },
                },
            ],
        };
        trackStore.set({ ...trackStore.value!, tracks: [duplicate, track] });

        await flushRafBatch();
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
        expect(lastEngineWrite('threshold')).toBe(-20);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(true);
    });

    it('restores truth to the recorded track when an earlier duplicate device id makes it ineligible', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        const original = trackStore.value?.tracks[0];
        if (!original) {
            throw new Error('Expected the Gluten track');
        }
        const duplicate = {
            ...original,
            id: 'track-t0',
            devices: [
                {
                    ...original.devices[0]!,
                    parameterValues: { ...original.devices[0]!.parameterValues, threshold: -40, ratio: 6 },
                },
            ],
        };
        trackStore.set({ ...trackStore.value!, tracks: [duplicate, original] });
        const writesBeforeRelease = engineWrites.length;

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);

        expect(engineWrites.slice(writesBeforeRelease)).toEqual([
            { trackId: TRACK_ID, deviceId: DEVICE_ID, paramId: 'threshold', value: -12 },
        ]);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
        expect(storedThreshold()).toBe(-12);
        expect(
            trackStore.value?.tracks.find((track) => track.id === 'track-t0')?.devices[0]?.parameterValues.threshold
        ).toBe(-40);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);
    });

    it('writes nothing when the recorded preview owner is missing', async () => {
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        await flushRafBatch();
        trackStore.set({ ...trackStore.value!, tracks: [] });
        const writesBeforeRelease = engineWrites.length;

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);

        // No project owner can supply truth, so the panel keeps its last preview without an engine write.
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
        expect(engineWrites).toHaveLength(writesBeforeRelease);
        expect(glutenPreviewLedger.isGlutenParamPreviewLive(DEVICE_ID, 'threshold')).toBe(false);
    });

    it('clears one device preview and its pending frame without clearing another device', async () => {
        const track = glutenBus({ threshold: -24, ratio: 4 });
        const first = track.devices[0]!;
        const second = { ...first, id: 'gluten-2', parameterValues: { threshold: -30, ratio: 4 } };
        trackStore.set({
            tracks: [{ ...track, devices: [first, second] }],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9, true);
        setGlutenParamWithAudio('gluten-2', 'threshold', -14, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -7, true);
        setGlutenParamWithAudio('gluten-2', 'threshold', -6, true);

        clearGlutenDevicePreviews(DEVICE_ID);
        hydrateGlutenPatchFromProject(DEVICE_ID);
        hydrateGlutenPatchFromProject('gluten-2');

        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
        expect(getGlutenState('gluten-2').patch.threshold).toBe(-6);
        const writesBeforeFlush = engineWrites.length;
        await flushRafBatch();
        expect(engineWrites.slice(writesBeforeFlush)).toEqual([
            { trackId: TRACK_ID, deviceId: 'gluten-2', paramId: 'threshold', value: -6 },
        ]);
    });

    it('restores linked engine truth when a replayed single write aborts', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const abortContexts: (HandlerValidationContext | undefined)[] = [];
        installAbortAfterWriteHandler(abortContexts);

        await expect(
            executeAppAction(
                {
                    type: 'setDeviceParameter',
                    payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
                },
                { undoEntryId: 'abort-single', replaysRecordedAction: true }
            )
        ).rejects.toThrow('abort after write');

        expect(abortContexts).toHaveLength(1);
        expect(abortContexts[0]?.replaysRecordedHistory).toBe(true);
        expect(engineWrites.slice(-3).map(({ paramId, value }) => [paramId, value])).toEqual([
            ['amount', 80],
            ['threshold', -12],
            ['ratio', 3],
        ]);
    });

    it('restores linked engine truth when a replayed batch write aborts', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const abortContexts: (HandlerValidationContext | undefined)[] = [];
        installAbortAfterWriteHandler(abortContexts);

        const result = await executeAppActionBatch(
            [
                {
                    type: 'setDeviceParameter',
                    payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 },
                },
            ],
            { undoEntryIds: ['abort-batch'], skipUndo: true }
        );

        expect(result.status).toBe('failed');
        expect(abortContexts).toHaveLength(1);
        expect(abortContexts[0]?.replaysRecordedHistory).toBe(true);
        expect(engineWrites.slice(-3).map(({ paramId, value }) => [paramId, value])).toEqual([
            ['amount', 80],
            ['threshold', -12],
            ['ratio', 3],
        ]);
    });

    it('moves Color with VCA type and saves both in one undo step', async () => {
        const before = undoDepth();

        setGlutenParamWithAudio(DEVICE_ID, 'vcaType', 2);
        await vi.waitFor(() => {
            expect(storedParam('vcaType')).toBe(2);
        });

        expect(storedParam('vcaCharacter')).toBe(0.008);
        expect(glutenStore.value?.[DEVICE_ID]?.patch.vcaType).toBe(2);
        expect(glutenStore.value?.[DEVICE_ID]?.patch.vcaCharacter).toBe(0.008);
        expect(undoDepth()).toBe(before + 1);
        expect(engineWrites.slice(-2).map(({ paramId, value }) => [paramId, value])).toEqual([
            ['vcaType', 2],
            ['vcaCharacter', 0.008],
        ]);

        const revision = currentNavigationRevision();
        await undo();

        expect(currentNavigationRevision()).toBeGreaterThan(revision);
        expect(storedParam('vcaType')).toBeUndefined();
        expect(storedParam('vcaCharacter')).toBeUndefined();
    });

    it('previews Color with VCA type while dragging and restores the saved Color on release', async () => {
        trackStore.set({
            tracks: [glutenBus({ vcaType: 2, vcaCharacter: 0.015 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const before = undoDepth();

        setGlutenParamWithAudio(DEVICE_ID, 'vcaType', 0, true);
        await flushRafBatch();

        expect(glutenStore.value?.[DEVICE_ID]?.patch.vcaCharacter).toBe(0);
        expect(storedParam('vcaType')).toBe(2);
        expect(storedParam('vcaCharacter')).toBe(0.015);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([
            ['vcaType', 0],
            ['vcaCharacter', 0],
        ]);

        setGlutenParamWithAudio(DEVICE_ID, 'vcaType', 2);
        await flushRafBatch();

        expect(glutenStore.value?.[DEVICE_ID]?.patch.vcaType).toBe(2);
        expect(glutenStore.value?.[DEVICE_ID]?.patch.vcaCharacter).toBe(0.015);
        expect(storedParam('vcaType')).toBe(2);
        expect(storedParam('vcaCharacter')).toBe(0.015);
        expect(undoDepth()).toBe(before);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([
            ['vcaType', 0],
            ['vcaCharacter', 0],
            ['vcaType', 2],
            ['vcaCharacter', 0.015],
        ]);
    });
});
