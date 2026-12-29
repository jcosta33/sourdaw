import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    captureAutomergeStorageTransactionScope,
    configureAutomergeStoragePort,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
    undoNavigationStore,
    undoStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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

import { getGlutenState, glutenStore } from '../../../stores/glutenStore';
import { hydrateGlutenPatchFromProject } from '../hydrateGlutenPatchFromProject';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

const commandDispatch = vi.hoisted(() => ({
    holdNextCommit: null as Promise<void> | null,
    settlementHeld: false,
    settlementChains: [] as Promise<void>[],
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: (...args: Parameters<typeof actual.executeUserAppAction>) => {
            const settled = (async () => {
                await actual.executeUserAppAction(...args);
                const hold = commandDispatch.holdNextCommit;
                if (hold !== null) {
                    commandDispatch.holdNextCommit = null;
                    commandDispatch.settlementHeld = true;
                    await hold;
                }
            })();
            const observed = settled.finally.bind(settled);
            settled.finally = (onFinally) => {
                const chained = observed(onFinally);
                commandDispatch.settlementChains.push(chained);
                return chained;
            };
            return settled;
        },
    };
});

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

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
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});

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

async function flushRafBatch(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

function currentNavigationRevision(): number {
    return undoNavigationStore.value?.revision ?? 0;
}

function lastEngineWrite(paramId: string): number | undefined {
    return engineWrites.findLast((write) => write.paramId === paramId)?.value;
}

type LinkedEngineSettings = { amount: number; threshold: number; ratio: number };

/** Gluten's Amount law as the engine applies it, with direct target writes landing after it. */
function linkedEngineAfterWrites(
    initial: LinkedEngineSettings,
    writes: readonly Readonly<{ paramId: string; value: number }>[]
): LinkedEngineSettings {
    const engine = { amount: initial.amount, threshold: initial.threshold, ratio: initial.ratio };
    for (const { paramId, value } of writes) {
        if (paramId === 'amount') {
            const clamped = Math.min(100, Math.max(0, value));
            const amount = clamped / 100;
            engine.amount = clamped;
            engine.threshold = -5 - 35 * amount;
            engine.ratio = 2 + 6 * amount;
        } else if (paramId === 'threshold' || paramId === 'ratio') {
            engine[paramId] = value;
        }
    }
    return engine;
}

async function holdThresholdCommitWithNewerPreview() {
    const release = Promise.withResolvers<void>();
    commandDispatch.holdNextCommit = release.promise;
    setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
    await vi.waitFor(() => {
        expect(commandDispatch.settlementHeld).toBe(true);
        expect(storedThreshold()).toBe(-9);
    });
    setGlutenParamWithAudio(DEVICE_ID, 'threshold', -30, true);
    await flushRafBatch();
    expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
    expect(lastEngineWrite('threshold')).toBe(-30);
    return release;
}

function conflictingThresholdEntry() {
    const payload = {
        deviceId: DEVICE_ID,
        paramId: 'threshold',
        value: -9,
        expectedTrackId: TRACK_ID,
        expectedDeviceType: 'gluten',
        expectedDeviceIds: [DEVICE_ID],
        expectedValue: -999,
        expectedValuePresent: true,
    };
    return {
        kind: 'action' as const,
        id: 'conflicting-threshold',
        label: 'Conflicting threshold change',
        timestamp: 0,
        source: 'manual' as const,
        action: { type: 'setDeviceParameter' as const, payload },
        inverseAction: { type: 'setDeviceParameter' as const, payload },
    };
}

function inertThresholdEntry() {
    return {
        kind: 'action' as const,
        id: 'inert-threshold',
        label: 'Inert threshold change',
        timestamp: 0,
        source: 'manual' as const,
        action: {
            type: 'setDeviceParameter' as const,
            payload: { deviceId: DEVICE_ID, paramId: 'threshold', value: -9 },
        },
        inverseAction: null,
    };
}

function noopThresholdEntry() {
    const payload = { deviceId: DEVICE_ID, paramId: 'threshold', value: -9 };
    return {
        kind: 'action' as const,
        id: 'noop-threshold',
        label: 'Threshold already at its value',
        timestamp: 0,
        source: 'manual' as const,
        action: { type: 'setDeviceParameter' as const, payload },
        inverseAction: { type: 'setDeviceParameter' as const, payload },
    };
}

function writingParameterEntry(id: string, paramId: string, value: number) {
    const payload = { deviceId: DEVICE_ID, paramId, value };
    return {
        kind: 'action' as const,
        id,
        label: `${paramId} edit`,
        timestamp: 0,
        source: 'manual' as const,
        action: { type: 'setDeviceParameter' as const, payload },
        inverseAction: { type: 'setDeviceParameter' as const, payload },
    };
}

function groupedThresholdFailure() {
    const valid = {
        kind: 'action' as const,
        id: 'valid-group-threshold',
        label: 'Threshold change',
        timestamp: 0,
        source: 'manual' as const,
        groupId: 'failed-threshold-group',
        groupLabel: 'Threshold group',
        action: {
            type: 'setDeviceParameter' as const,
            payload: { deviceId: DEVICE_ID, paramId: 'threshold', value: -9 },
        },
        inverseAction: {
            type: 'setDeviceParameter' as const,
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'threshold',
                value: -24,
                expectedTrackId: TRACK_ID,
                expectedDeviceType: 'gluten',
                expectedDeviceIds: [DEVICE_ID],
                expectedValue: -9,
                expectedValuePresent: true,
            },
        },
    };
    const conflicting = {
        ...conflictingThresholdEntry(),
        id: 'conflicting-group-threshold',
        groupId: 'failed-threshold-group',
        groupLabel: 'Threshold group',
    };
    return [valid, conflicting];
}

describe('Gluten parameter changes are undoable', () => {
    beforeEach(() => {
        engineWrites.length = 0;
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
        commandDispatch.holdNextCommit = null;
        commandDispatch.settlementHeld = false;
        commandDispatch.settlementChains.length = 0;

        // Deliberately not the descriptor default of -18. A guard that starts at
        // the default cannot tell "restored the previous value" from "fell back
        // to the default".
        const bus = glutenBus({ threshold: -24, ratio: 4 });
        trackStore.set({ tracks: [bus], selectedTrackId: TRACK_ID, ghostClips: [] });
        glutenStore.set({});
    });

    afterEach(() => {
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
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(90);

        agentProjectRepairStateStore.set(repairRequired);
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);

        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-33);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(6.8);
            expect(engineWrites.slice(-3).map((write) => [write.paramId, write.value])).toEqual([
                ['amount', 80],
                ['threshold', -33],
                ['ratio', 6.8],
            ]);
        });
        expect(storedParam('amount')).toBe(80);
        expect(storedParam('threshold')).toBe(-33);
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
        expect(storedParam('threshold')).toBeUndefined();
        expect(storedParam('ratio')).toBeUndefined();
        expect(undoDepth()).toBe(before);
    });

    it('restores derived Threshold and Ratio after an in-flight Amount settlement follows undo', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const releaseSettlement = Promise.withResolvers<void>();
        commandDispatch.holdNextCommit = releaseSettlement.promise;

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await vi.waitFor(() => {
            expect(commandDispatch.settlementHeld).toBe(true);
            expect(storedParam('amount')).toBe(90);
        });

        await undo();
        expect(storedParam('amount')).toBe(80);
        expect(storedParam('threshold')).toBeUndefined();
        expect(storedParam('ratio')).toBeUndefined();

        releaseSettlement.resolve();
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

        await undo();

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

    it('keeps a pending Threshold commit when a newer resting Amount releases its linked preview', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const release = Promise.withResolvers<void>();
        commandDispatch.holdNextCommit = release.promise;
        const undoDepthBefore = undoDepth();

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await vi.waitFor(() => {
            expect(commandDispatch.settlementHeld).toBe(true);
            expect(storedThreshold()).toBe(-9);
        });
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        await flushRafBatch();
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);

        expect(undoDepth()).toBe(undoDepthBefore + 1);
        release.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(3);
            expect(lastEngineWrite('amount')).toBe(80);
            expect(lastEngineWrite('threshold')).toBe(-9);
        });
        expect(storedThreshold()).toBe(-9);
    });

    it('does not write a held linked target when the source rests during a pending direct commit', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const handlerStarted = Promise.withResolvers<void>();
        const handlerRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                // The async barrier cannot certify synchronous isolated-project preview.
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    handlerStarted.resolve();
                    await handlerRelease.promise;
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });

        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
        await handlerStarted.promise;
        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90, true);
        await flushRafBatch();
        const heldWrites = engineWrites.filter((write) => write.paramId === 'threshold').length;

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 80);

        expect(engineWrites.filter((write) => write.paramId === 'threshold')).toHaveLength(heldWrites);
        handlerRelease.resolve();
        await vi.waitFor(() => {
            expect(storedThreshold()).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(80);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
            expect(lastEngineWrite('amount')).toBe(80);
            expect(lastEngineWrite('threshold')).toBe(-9);
        });
    });

    it('does not settle a held linked target when a held source rests at project truth', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const sourceHold = Promise.withResolvers<void>();
        commandDispatch.holdNextCommit = sourceHold.promise;

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await vi.waitFor(() => {
            expect(commandDispatch.settlementHeld).toBe(true);
            expect(storedParam('amount')).toBe(90);
        });
        const sourceSettlement = commandDispatch.settlementChains.at(-1);
        expect(sourceSettlement).toBeDefined();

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
                // The async barrier cannot certify synchronous isolated-project preview.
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
        const targetSettlement = commandDispatch.settlementChains.at(-1);
        expect(targetSettlement).toBeDefined();
        expect(storedThreshold()).toBe(-36.5);
        const thresholdWrites = engineWrites.filter((write) => write.paramId === 'threshold').length;
        const settlementsBeforeSource = commandDispatch.settlementChains.length;

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await vi.waitFor(() => {
            expect(commandDispatch.settlementChains.length).toBeGreaterThan(settlementsBeforeSource);
        });
        const restingSettlement = commandDispatch.settlementChains.at(-1);
        await restingSettlement;

        expect(storedThreshold()).toBe(-36.5);
        expect(engineWrites.filter((write) => write.paramId === 'threshold')).toHaveLength(thresholdWrites);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);

        handlerRelease.resolve();
        await targetSettlement;
        expect(storedThreshold()).toBe(-9);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
        expect(lastEngineWrite('threshold')).toBe(-9);

        sourceHold.resolve();
        await sourceSettlement;
        expect(storedThreshold()).toBe(-9);
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(90);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
        expect(lastEngineWrite('amount')).toBe(90);
        expect(lastEngineWrite('threshold')).toBe(-9);
    });

    it('keeps a newer Threshold preview when a pending Amount commit re-derives it', async () => {
        trackStore.set({
            tracks: [glutenBus({ amount: 80, threshold: -33, ratio: 6.8 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        const release = Promise.withResolvers<void>();
        commandDispatch.holdNextCommit = release.promise;

        setGlutenParamWithAudio(DEVICE_ID, 'amount', 90);
        await vi.waitFor(() => {
            expect(commandDispatch.settlementHeld).toBe(true);
            expect(storedParam('amount')).toBe(90);
        });
        setGlutenParamWithAudio(DEVICE_ID, 'threshold', -20, true);
        await flushRafBatch();
        release.resolve();

        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(90);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-20);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(7.4);
            expect(lastEngineWrite('amount')).toBe(90);
            expect(lastEngineWrite('threshold')).toBe(-20);
            expect(lastEngineWrite('ratio')).toBe(7.4);
        });
    });

    it.each(['undo', 'redo'] as const)(
        'leaves a newer preview when a refused %s cannot change project truth',
        async (direction) => {
            const release = await holdThresholdCommitWithNewerPreview();
            const revision = currentNavigationRevision();
            const entry = conflictingThresholdEntry();
            undoHistoryStore.set(direction === 'undo' ? { past: [entry], future: [] } : { past: [], future: [entry] });

            await (direction === 'undo' ? undo() : redo());

            expect(currentNavigationRevision()).toBe(revision);
            expect(storedThreshold()).toBe(-9);
            release.resolve();
            await vi.waitFor(() => {
                expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
                expect(lastEngineWrite('threshold')).toBe(-30);
            });
        }
    );

    it.each(['undo', 'redo'] as const)(
        'keeps a newer Threshold preview after an unrelated writing $direction',
        async (direction) => {
            const release = await holdThresholdCommitWithNewerPreview();
            const revision = currentNavigationRevision();
            const entry = writingParameterEntry(`unrelated-${direction}`, 'attack', 25);
            undoHistoryStore.set(direction === 'undo' ? { past: [entry], future: [] } : { past: [], future: [entry] });

            await (direction === 'undo' ? undo() : redo());

            expect(storedParam('attack')).toBe(25);
            expect(currentNavigationRevision()).toBeGreaterThan(revision);
            expect(storedThreshold()).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
            expect(lastEngineWrite('threshold')).toBe(-30);

            release.resolve();
            await vi.waitFor(() => {
                expect(storedThreshold()).toBe(-9);
                expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
                expect(lastEngineWrite('threshold')).toBe(-30);
            });
        }
    );

    it.each(['undo', 'redo'] as const)(
        'lets a writing $direction of Threshold win over its newer preview',
        async (direction) => {
            const release = await holdThresholdCommitWithNewerPreview();
            const revision = currentNavigationRevision();
            const entry = writingParameterEntry(`writing-threshold-${direction}`, 'threshold', -24);
            undoHistoryStore.set(direction === 'undo' ? { past: [entry], future: [] } : { past: [], future: [entry] });

            await (direction === 'undo' ? undo() : redo());

            expect(currentNavigationRevision()).toBeGreaterThan(revision);
            expect(storedThreshold()).toBe(-24);
            release.resolve();
            await vi.waitFor(() => {
                expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
                expect(lastEngineWrite('threshold')).toBe(-24);
            });
        }
    );

    it('leaves a newer preview when an inert-only undo changes no project truth', async () => {
        const release = await holdThresholdCommitWithNewerPreview();
        const revision = currentNavigationRevision();
        undoHistoryStore.set({ past: [inertThresholdEntry()], future: [] });

        await undo();

        expect(currentNavigationRevision()).toBe(revision);
        expect(storedThreshold()).toBe(-9);
        release.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
            expect(lastEngineWrite('threshold')).toBe(-30);
        });
    });

    it.each(['undo', 'redo'] as const)('leaves a newer preview when a no-op %s writes nothing', async (direction) => {
        const release = await holdThresholdCommitWithNewerPreview();
        const revision = currentNavigationRevision();
        const entry = noopThresholdEntry();
        undoHistoryStore.set(direction === 'undo' ? { past: [entry], future: [] } : { past: [], future: [entry] });

        await (direction === 'undo' ? undo() : redo());

        expect(currentNavigationRevision()).toBe(revision);
        expect(storedThreshold()).toBe(-9);
        release.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
            expect(lastEngineWrite('threshold')).toBe(-30);
        });
    });

    it('leaves a newer preview when an applied legacy callback has no project write', async () => {
        const release = await holdThresholdCommitWithNewerPreview();
        const revision = currentNavigationRevision();
        let callbackRan = false;
        undoHistoryStore.set({
            past: [
                {
                    kind: 'callback' as const,
                    id: 'legacy-callback',
                    label: 'Legacy callback',
                    timestamp: 0,
                    source: 'manual' as const,
                    undo: () => {
                        callbackRan = true;
                    },
                    redo: () => undefined,
                },
            ],
            future: [],
        });

        await undo();

        expect(callbackRan).toBe(true);
        expect(currentNavigationRevision()).toBe(revision);
        expect(storedThreshold()).toBe(-9);
        release.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
            expect(lastEngineWrite('threshold')).toBe(-30);
        });
    });

    it('leaves a newer preview when a grouped undo refuses before writing', async () => {
        const release = await holdThresholdCommitWithNewerPreview();
        const revision = currentNavigationRevision();
        undoHistoryStore.set({ past: groupedThresholdFailure(), future: [] });

        const outcome = await undo();

        expect(outcome.headConsumed).toBe(false);
        expect(currentNavigationRevision()).toBe(revision);
        expect(storedThreshold()).toBe(-9);
        release.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-30);
            expect(lastEngineWrite('threshold')).toBe(-30);
        });
    });

    it('defers a settlement that lands during a writing undo until the replay outcome is known', async () => {
        const release = await holdThresholdCommitWithNewerPreview();
        const settlement = commandDispatch.settlementChains.at(-1);
        expect(settlement).toBeDefined();
        const revision = currentNavigationRevision();
        const handlers = getArrangementHandlers();
        const realHandler = handlers.setDeviceParameter;
        const handlerStarted = Promise.withResolvers<void>();
        const handlerRelease = Promise.withResolvers<void>();
        clearHandlerRegistry();
        registerHandlerMap({
            ...handlers,
            setDeviceParameter: {
                ...realHandler,
                // The async barrier cannot certify synchronous isolated-project preview.
                previewExecution: undefined,
                execute: async (action, context) => {
                    const transactionScope = captureAutomergeStorageTransactionScope();
                    handlerStarted.resolve();
                    await handlerRelease.promise;
                    return transactionScope(() => realHandler.execute(action, context));
                },
            },
        });
        const engineWriteCount = engineWrites.length;

        const undoPromise = undo();
        await handlerStarted.promise;
        release.resolve();
        await settlement;
        expect(engineWrites.length).toBe(engineWriteCount);
        handlerRelease.resolve();
        await undoPromise;

        expect(currentNavigationRevision()).toBeGreaterThan(revision);
        expect(storedThreshold()).toBe(-24);
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
            expect(lastEngineWrite('threshold')).toBe(-24);
        });
        expect(storedThreshold()).toBe(-24);
    });

    it('drops a newer preview when a writing redo lands while a Gluten settlement is pending', async () => {
        const release = await holdThresholdCommitWithNewerPreview();
        const revision = currentNavigationRevision();
        undoHistoryStore.set({
            past: [],
            future: [
                {
                    kind: 'action' as const,
                    id: 'redo-threshold',
                    label: 'Redo threshold',
                    timestamp: 0,
                    source: 'manual' as const,
                    action: {
                        type: 'setDeviceParameter' as const,
                        payload: { deviceId: DEVICE_ID, paramId: 'threshold', value: -24 },
                    },
                    inverseAction: null,
                },
            ],
        });

        await redo();

        expect(currentNavigationRevision()).toBeGreaterThan(revision);
        expect(storedThreshold()).toBe(-24);

        release.resolve();
        await vi.waitFor(() => {
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-24);
            expect(lastEngineWrite('threshold')).toBe(-24);
        });
        expect(storedThreshold()).toBe(-24);
    });

    it.each<{ label: string; saved: Record<string, number>; resting: number }>([
        { label: 'saved Amount', saved: { amount: 80, threshold: -12, ratio: 3 }, resting: 80 },
        { label: 'unsaved Amount', saved: { threshold: -12, ratio: 3 }, resting: 50 },
    ])(
        'does not re-derive linked targets when a $label source releases during a pending target commit',
        async ({ saved, resting }) => {
            const initialEngine = {
                amount: saved.amount ?? 50,
                threshold: saved.threshold ?? -18,
                ratio: saved.ratio ?? 4,
            };
            trackStore.set({
                tracks: [glutenBus(saved)],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            const handlers = getArrangementHandlers();
            const realHandler = handlers.setDeviceParameter;
            const sourceStarted = Promise.withResolvers<void>();
            const sourceGate = Promise.withResolvers<void>();
            const targetStarted = Promise.withResolvers<void>();
            const targetGate = Promise.withResolvers<void>();
            const restingStarted = Promise.withResolvers<void>();
            const restingGate = Promise.withResolvers<void>();
            clearHandlerRegistry();
            registerHandlerMap({
                ...handlers,
                setDeviceParameter: {
                    ...realHandler,
                    // The async barrier cannot certify synchronous isolated-project preview.
                    previewExecution: undefined,
                    execute: async (action, context) => {
                        const transactionScope = captureAutomergeStorageTransactionScope();
                        if (action.payload.paramId === 'amount' && action.payload.value === resting) {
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
            const sourceSettlement = commandDispatch.settlementChains.at(-1);
            expect(sourceSettlement).toBeDefined();

            setGlutenParamWithAudio(DEVICE_ID, 'threshold', -9);
            await targetStarted.promise;
            const targetSettlement = commandDispatch.settlementChains.at(-1);
            expect(targetSettlement).toBeDefined();

            sourceGate.resolve();
            setGlutenParamWithAudio(DEVICE_ID, 'amount', resting);
            await restingStarted.promise;
            const restingSettlement = commandDispatch.settlementChains.at(-1);
            expect(restingSettlement).toBeDefined();

            await sourceSettlement;
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
            const thresholdWrites = engineWrites.filter((write) => write.paramId === 'threshold').length;

            restingGate.resolve();
            await restingSettlement;

            expect(storedParam('amount')).toBe(resting);
            expect(storedParam('ratio')).toBe(7.4);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(7.4);
            expect(lastEngineWrite('ratio')).toBe(7.4);
            expect(engineWrites.filter((write) => write.paramId === 'threshold')).toHaveLength(thresholdWrites);

            targetGate.resolve();
            await targetSettlement;

            expect(storedParam('amount')).toBe(resting);
            expect(storedParam('threshold')).toBe(-9);
            expect(storedParam('ratio')).toBe(7.4);
            expect(getGlutenState(DEVICE_ID).patch.amount).toBe(resting);
            expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-9);
            expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(7.4);
            expect(lastEngineWrite('amount')).toBe(resting);
            expect(lastEngineWrite('threshold')).toBe(-9);
            expect(lastEngineWrite('ratio')).toBe(7.4);
            expect(linkedEngineAfterWrites(initialEngine, engineWrites)).toEqual({
                amount: resting,
                threshold: -9,
                ratio: 7.4,
            });
        }
    );

    it('keeps linked values untouched when a deleted-source skip write is undone and redone', async () => {
        trackStore.set({
            tracks: [glutenBus({ threshold: -12, ratio: 3 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 50, skipLinkedParameters: true },
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('amount')).toBe(50);
        expect(storedParam('threshold')).toBe(-12);
        expect(storedParam('ratio')).toBe(3);
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(50);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(3);
        // This forward action is the source-only leg a bridge commit records; its settlement
        // reconciles the engine. A history replay has no bridge settlement, so undo and redo must
        // restore the saved linked engine values themselves.
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([['amount', 50]]);

        const entry = undoHistoryStore.value?.past.at(-1);
        if (entry?.kind !== 'action') {
            throw new Error('Expected an action undo entry');
        }
        const inverse = entry.inverseAction;
        const redoAction = entry.redoAction;
        if (inverse?.type !== 'setDeviceParameter' || redoAction?.type !== 'setDeviceParameter') {
            throw new Error('Expected setDeviceParameter replay actions');
        }
        expect(inverse.payload.deleteParameter).toBe(true);
        expect(inverse.payload.skipLinkedParameters).toBe(true);
        expect(inverse.payload.linkedValues).toBeUndefined();
        expect(redoAction.payload.skipLinkedParameters).toBe(true);
        expect(redoAction.payload.linkedValues).toBeUndefined();

        engineWrites.length = 0;
        await undo();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('amount')).toBeUndefined();
        expect(storedParam('threshold')).toBe(-12);
        expect(storedParam('ratio')).toBe(3);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(3);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([
            ['amount', 50],
            ['threshold', -12],
            ['ratio', 3],
        ]);
        const undoEngine = linkedEngineAfterWrites({ amount: 50, threshold: -12, ratio: 3 }, engineWrites);
        expect(undoEngine).toEqual({ amount: 50, threshold: -12, ratio: 3 });

        engineWrites.length = 0;
        await redo();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('amount')).toBe(50);
        expect(storedParam('threshold')).toBe(-12);
        expect(storedParam('ratio')).toBe(3);
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(50);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-12);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(3);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([
            ['amount', 50],
            ['threshold', -12],
            ['ratio', 3],
        ]);
        const redoEngine = linkedEngineAfterWrites({ amount: 50, threshold: -12, ratio: 3 }, engineWrites);
        expect(redoEngine).toEqual({ amount: 50, threshold: -12, ratio: 3 });
    });

    it('keeps unsaved linked targets aligned when a deleted-source skip write is undone and redone', async () => {
        trackStore.set({
            tracks: [glutenBus({})],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);

        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 50, skipLinkedParameters: true },
        });
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('amount')).toBe(50);
        expect(storedParam('threshold')).toBeUndefined();
        expect(storedParam('ratio')).toBeUndefined();
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(50);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-22.5);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(5);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([['amount', 50]]);

        engineWrites.length = 0;
        await undo();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('amount')).toBeUndefined();
        expect(storedParam('threshold')).toBeUndefined();
        expect(storedParam('ratio')).toBeUndefined();
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(50);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-18);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(4);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([
            ['amount', 50],
            ['threshold', -18],
            ['ratio', 4],
        ]);
        const undoEngine = linkedEngineAfterWrites({ amount: 50, threshold: -18, ratio: 4 }, engineWrites);
        expect(undoEngine).toEqual({ amount: 50, threshold: -18, ratio: 4 });

        engineWrites.length = 0;
        await redo();
        hydrateGlutenPatchFromProject(DEVICE_ID);

        expect(storedParam('amount')).toBe(50);
        expect(storedParam('threshold')).toBeUndefined();
        expect(storedParam('ratio')).toBeUndefined();
        expect(getGlutenState(DEVICE_ID).patch.amount).toBe(50);
        expect(getGlutenState(DEVICE_ID).patch.threshold).toBe(-22.5);
        expect(getGlutenState(DEVICE_ID).patch.ratio).toBe(5);
        expect(engineWrites.map(({ paramId, value }) => [paramId, value])).toEqual([
            ['amount', 50],
            ['threshold', -22.5],
            ['ratio', 5],
        ]);
        const redoEngine = linkedEngineAfterWrites({ amount: 50, threshold: -18, ratio: 4 }, engineWrites);
        expect(redoEngine).toEqual({ amount: 50, threshold: -22.5, ratio: 5 });
    });
});
