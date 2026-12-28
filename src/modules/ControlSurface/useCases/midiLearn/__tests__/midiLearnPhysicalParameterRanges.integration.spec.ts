import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    getAllTracks,
    getDeviceParameterRange,
    getPluginById,
    createMappedDeviceParameterGesture,
    getArrangementHandlers,
    setTrackGain as setTrackGainArrangement,
    setTrackPan as setTrackPanArrangement,
} from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandDeviceVersionsPort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    executeAppAction,
    productionBriefAdmissionPort,
    redo,
    setActionHistoryMetadataPort,
    undo,
    undoRecordingSettlementPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';
import {
    captureProjectMutationAuthorization,
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { findFermenterDevice } from '#/modules/Fermenter/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { handleCompleteMidiLearn } from '../../../handlers/midiLearn/handleRestoreMidiLearnMappings';
import { midiLearnStore, type LearningTarget } from '../../../stores/midiLearnStore';
import { getControlSurfaceHandlers } from '../../getControlSurfaceHandlers';
import { createMappedDeviceParameterCoordinator } from '../createMappedDeviceParameterCoordinator';
import { handleMidiMessage } from '../handleMidiMessage';
import { setMidiLearnDependencies } from '../midiLearnDependencies';

/**
 * End-to-end integration proof for audit finding C11:
 * learning a `deviceParam` or `fermenterGlobalParam` must capture its declared
 * physical `[min, max]` span and `scaleMode` from the owning descriptor so that
 * sweeping MIDI CC 0..127 (7-bit or 14-bit `normalized`) drives real physical
 * parameter values through `setDeviceParameter`, `setFermenterMappedParam`, and
 * armed `recordAutomationValue` instead of clamping to `[0, 1]`.
 */
const mocks = vi.hoisted(() => ({
    updateDeviceParam: vi.fn(),
    setFermenterMappedParam: vi.fn(),
    recordAutomationValue: vi.fn(),
    isPlaying: false,
    playheadPosition: 0,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.updateDeviceParam,
}));

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'audio',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#fff',
    clips: [],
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
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

function learnTarget(target: LearningTarget, channel: number, cc: number, mappingId: string) {
    const current = midiLearnStore.value ?? {
        mappingsSchemaVersion: 1,
        mappings: [],
        isLearning: false,
        learningTarget: null,
    };
    midiLearnStore.set({ ...current, isLearning: true, learningTarget: target });

    const action = {
        type: 'completeMidiLearn' as const,
        payload: { channel, cc, mappingId },
    };
    const description = handleCompleteMidiLearn.describe(action);
    const result = handleCompleteMidiLearn.execute(action);
    expect(result).toEqual({ status: 'written' });
    return description;
}

registerDeviceEnginePorts();

const beginMappedDeviceParameterGesture = createMappedDeviceParameterGesture({
    captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
    captureRecordingAuthority: captureTouchAutomationRecordingAuthority,
});

describe('MIDI Learn physical parameter ranges (C11 integration)', () => {
    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    beforeEach(async () => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('MIDI physical ranges');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        vi.clearAllMocks();
        mocks.isPlaying = false;
        mocks.playheadPosition = 0;

        trackStore.set({
            tracks: [
                {
                    ...baseTrack,
                    id: 'track-fx',
                    devices: [
                        {
                            id: 'dev-bacteria',
                            name: 'Bacteria',
                            type: 'bacteria',
                            bypassed: false,
                            parameterValues: {},
                        },
                        {
                            id: 'dev-gluten',
                            name: 'Gluten',
                            type: 'gluten',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
                {
                    ...baseTrack,
                    id: 'track-ferm',
                    kind: 'midi',
                    automationMode: 'write',
                    devices: [
                        {
                            id: 'dev-ferm',
                            name: 'Fermenter',
                            type: 'fermenter',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
            ],
            selectedTrackId: null,
            ghostClips: [],
        });

        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: false,
            learningTarget: null,
        });

        settlePendingProjectWritesAndCaptureRevision();
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        setMidiLearnDependencies({
            setTrackGainArrangement,
            setTrackPanArrangement,
            setDeviceParameter: sample,
            setFermenterMappedParam: mocks.setFermenterMappedParam,
            findFermenterDevice,
            recordAutomationValue: mocks.recordAutomationValue,
            getTransportIsPlaying: () => mocks.isPlaying,
            getTransportPlayheadPosition: () => mocks.playheadPosition,
            getAllTracks,
            resolveDeviceParameterRange: (input) => {
                const range = getDeviceParameterRange(input);
                if (!range) {
                    return null;
                }
                return { min: range.min, max: range.max, scaleMode: range.scaling };
            },
            resolveFermenterParameterRange: (paramId) => {
                const paramDef = getPluginById('fermenter')?.parameters.find((param) => param.id === paramId);
                if (!paramDef || paramDef.maxValue <= paramDef.minValue) {
                    return null;
                }
                return {
                    min: paramDef.minValue,
                    max: paramDef.maxValue,
                    scaleMode: paramDef.scaling === 'log' ? 'log' : 'linear',
                };
            },
        });
    });

    it('learns and sweeps a log frequency deviceParam across [20, 20000] Hz in both 7-bit and 14-bit modes', async () => {
        learnTarget(
            {
                targetType: 'deviceParam',
                trackId: 'track-fx',
                deviceId: 'dev-bacteria',
                paramId: 'filterCutoff',
            },
            0,
            74,
            'map-cutoff'
        );

        expect(midiLearnStore.value?.mappings[0]).toMatchObject({
            minValue: 20,
            maxValue: 20_000,
            scaleMode: 'log',
        });

        handleMidiMessage(0, 74, 0);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-bacteria',
            'filterCutoff',
            20,
        ]);

        // 7-bit CC 64 lands on geometric log curve (~650.09 Hz), not clamped to [0, 1] or linear 10 kHz.
        handleMidiMessage(0, 74, 64);
        const expected7BitMid = 20 * (20_000 / 20) ** (64 / 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.[3]).toBeCloseTo(expected7BitMid, 5);

        // 14-bit normalized midpoint lands at exact geometric midpoint sqrt(20 * 20000).
        handleMidiMessage(0, 74, 64, 0.5);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.[3]).toBeCloseTo(Math.sqrt(20 * 20_000), 5);

        handleMidiMessage(0, 74, 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-bacteria',
            'filterCutoff',
            20_000,
        ]);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.filterCutoff).toBeUndefined();
        await vi.waitFor(() => {
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.filterCutoff).toBe(20_000);
        });
    });

    it('learns and sweeps negative-to-zero dB, negative-to-positive, ratio, and [0, 1] boolean deviceParams accurately', async () => {
        learnTarget(
            { targetType: 'deviceParam', trackId: 'track-fx', deviceId: 'dev-gluten', paramId: 'threshold' },
            0,
            10,
            'map-thresh'
        );
        learnTarget(
            { targetType: 'deviceParam', trackId: 'track-fx', deviceId: 'dev-gluten', paramId: 'makeup' },
            0,
            11,
            'map-makeup'
        );
        learnTarget(
            { targetType: 'deviceParam', trackId: 'track-fx', deviceId: 'dev-gluten', paramId: 'ratio' },
            0,
            12,
            'map-ratio'
        );
        learnTarget(
            { targetType: 'deviceParam', trackId: 'track-fx', deviceId: 'dev-gluten', paramId: 'deltaListen' },
            0,
            13,
            'map-delta'
        );

        // Threshold [-60, 0] dB
        handleMidiMessage(0, 10, 0);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'threshold',
            -60,
        ]);
        handleMidiMessage(0, 10, 64, 0.5);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'threshold',
            -30,
        ]);
        handleMidiMessage(0, 10, 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'threshold',
            0,
        ]);

        await vi.waitFor(() => expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues.threshold).toBe(0));

        // Makeup [-12, 24] dB
        handleMidiMessage(0, 11, 0);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'makeup',
            -12,
        ]);
        handleMidiMessage(0, 11, 64, 0.5);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual(['track-fx', 'dev-gluten', 'makeup', 6]);
        handleMidiMessage(0, 11, 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'makeup',
            24,
        ]);

        await vi.waitFor(() => expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues.makeup).toBe(24));

        // Ratio [1, 20]
        handleMidiMessage(0, 12, 0);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual(['track-fx', 'dev-gluten', 'ratio', 1]);
        handleMidiMessage(0, 12, 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual(['track-fx', 'dev-gluten', 'ratio', 20]);

        await vi.waitFor(() => expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues.ratio).toBe(20));

        // Stepped boolean [0, 1]
        handleMidiMessage(0, 13, 0);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'deltaListen',
            0,
        ]);
        handleMidiMessage(0, 13, 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-gluten',
            'deltaListen',
            1,
        ]);
        await vi.waitFor(() => expect(trackStore.value?.tracks[0]?.devices[1]?.parameterValues.deltaListen).toBe(1));
    });

    it('learns and sweeps fermenterGlobalParam in physical units for both setFermenterMappedParam and armed recordAutomationValue', () => {
        mocks.isPlaying = true;
        mocks.playheadPosition = 8.25;

        learnTarget({ targetType: 'fermenterGlobalParam', paramId: 'filterCutoff' }, 1, 74, 'map-ferm-cut');
        learnTarget({ targetType: 'fermenterGlobalParam', paramId: 'compThreshold' }, 1, 75, 'map-ferm-comp');

        // Log Hz parameter (20..20000 Hz)
        handleMidiMessage(1, 74, 0);
        expect(mocks.setFermenterMappedParam).toHaveBeenLastCalledWith({
            deviceId: 'dev-ferm',
            paramId: 'filterCutoff',
            value: 20,
        });
        expect(mocks.recordAutomationValue).toHaveBeenLastCalledWith('track-ferm', 'dev-ferm:filterCutoff', 20, 8.25);

        handleMidiMessage(1, 74, 64, 0.5);
        const geoMid = Math.sqrt(20 * 20_000);
        const lastFermenterWrite = mocks.setFermenterMappedParam.mock.calls.at(-1)?.[0] as
            { deviceId: string; paramId: string; value: number } | undefined;
        expect(lastFermenterWrite).toMatchObject({
            deviceId: 'dev-ferm',
            paramId: 'filterCutoff',
        });
        expect(lastFermenterWrite?.value).toBeCloseTo(geoMid, 5);
        expect(mocks.recordAutomationValue.mock.calls.at(-1)?.[2]).toBeCloseTo(geoMid, 5);

        handleMidiMessage(1, 74, 127);
        expect(mocks.setFermenterMappedParam).toHaveBeenLastCalledWith({
            deviceId: 'dev-ferm',
            paramId: 'filterCutoff',
            value: 20_000,
        });
        expect(mocks.recordAutomationValue).toHaveBeenLastCalledWith(
            'track-ferm',
            'dev-ferm:filterCutoff',
            20_000,
            8.25
        );

        // Negative dB parameter (-60..0 dB)
        handleMidiMessage(1, 75, 0);
        expect(mocks.setFermenterMappedParam).toHaveBeenLastCalledWith({
            deviceId: 'dev-ferm',
            paramId: 'compThreshold',
            value: -60,
        });
        expect(mocks.recordAutomationValue).toHaveBeenLastCalledWith('track-ferm', 'dev-ferm:compThreshold', -60, 8.25);

        handleMidiMessage(1, 75, 64, 0.5);
        expect(mocks.setFermenterMappedParam).toHaveBeenLastCalledWith({
            deviceId: 'dev-ferm',
            paramId: 'compThreshold',
            value: -30,
        });
        expect(mocks.recordAutomationValue).toHaveBeenLastCalledWith('track-ferm', 'dev-ferm:compThreshold', -30, 8.25);
    });

    it('preserves real Command undo/redo round-trip and conflict detection after learning a physical-range mapping', async () => {
        clearHandlerRegistry();
        clearUndoHistory();
        productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        productionBriefAdmissionPort.setSubscription(() => () => undefined);
        undoReplayPreparationPort.setProvider(() => null);
        undoRecordingSettlementPort.setProvider(() => undefined);
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        commandProjectRevisionPort.setProvider(() => 'test-project-revision');
        commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites(
            (expectedRevision) => commandProjectRevisionPort.capture() === expectedRevision
        );
        commandProjectRevisionPort.configureMutationAuthority({
            revisionProvider: captureProjectRevision,
            captureMutationAuthorization: captureProjectMutationAuthorization,
        });
        commandDeviceVersionsPort.setDeviceTypeResolver(({ deviceIds }) =>
            Object.fromEntries(deviceIds.map((deviceId) => [deviceId, 'neutral-device-type']))
        );
        commandDeviceVersionsPort.setResolver(() => 'neutral-device-version');
        commandTrackDefaultsPort.setTrackColorProvider(() => '#808080');
        const notifyEmit = vi.fn(() => Promise.resolve());
        setNotificationEventBus({ emit: notifyEmit, on: vi.fn(() => () => undefined) });
        registerHandlerMap(getControlSurfaceHandlers());

        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [],
            isLearning: true,
            learningTarget: {
                targetType: 'deviceParam',
                trackId: 'track-fx',
                deviceId: 'dev-bacteria',
                paramId: 'filterCutoff',
            },
        });

        await executeAppAction({
            type: 'completeMidiLearn',
            payload: { channel: 0, cc: 74, mappingId: 'map-undo-test' },
        });
        expect(midiLearnStore.value?.isLearning).toBe(false);
        expect(midiLearnStore.value?.mappings).toHaveLength(1);

        // Remove the device before undo/redo so neither replay can re-resolve it.
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });

        const undoResult = await undo();
        expect(undoResult).toEqual({ headConsumed: true });
        expect(midiLearnStore.value?.mappings).toEqual([]);

        // Real Command redo() replays `redoAction` while `isLearning` is false;
        // without `redoAction`, redo would replay `completeMidiLearn` and no-op.
        await redo();
        expect(midiLearnStore.value?.mappings).toEqual([
            {
                id: 'map-undo-test',
                channel: 0,
                cc: 74,
                targetType: 'deviceParam',
                trackId: 'track-fx',
                deviceId: 'dev-bacteria',
                paramId: 'filterCutoff',
                minValue: 20,
                maxValue: 20_000,
                scaleMode: 'log',
            },
        ]);

        // Mutate mappings concurrently so a subsequent undo detects conflict and keeps the concurrent edit.
        const currentMapping = midiLearnStore.value?.mappings[0];
        if (!currentMapping) {
            throw new Error('Expected restored mapping after redo');
        }
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [{ ...currentMapping, minValue: 100 }],
            isLearning: false,
            learningTarget: null,
        });
        const conflictUndoResult = await undo();
        expect(conflictUndoResult).toEqual({ headConsumed: false });
        expect(notifyEmit).toHaveBeenCalledWith('ui.notify', expect.objectContaining({ level: 'warning' }));
        expect(midiLearnStore.value?.mappings[0]?.minValue).toBe(100);
    });

    it('falls back cleanly to [0, 1] linear when the device or parameter descriptor cannot be resolved', () => {
        learnTarget(
            {
                targetType: 'deviceParam',
                trackId: 'track-fx',
                deviceId: 'unknown-device',
                paramId: 'mysteryParam',
            },
            0,
            90,
            'map-fallback'
        );

        expect(midiLearnStore.value?.mappings[0]).toMatchObject({
            minValue: 0,
            maxValue: 1,
            scaleMode: 'linear',
        });
    });

    it('preserves user-customized subranges on existing mappings untouched', async () => {
        midiLearnStore.set({
            mappingsSchemaVersion: 1,
            mappings: [
                {
                    id: 'custom-subrange',
                    channel: 0,
                    cc: 74,
                    targetType: 'deviceParam',
                    trackId: 'track-fx',
                    deviceId: 'dev-bacteria',
                    paramId: 'filterCutoff',
                    minValue: 200,
                    maxValue: 4000,
                    scaleMode: 'linear',
                },
            ],
            isLearning: false,
            learningTarget: null,
        });

        handleMidiMessage(0, 74, 0);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-bacteria',
            'filterCutoff',
            200,
        ]);
        handleMidiMessage(0, 74, 64, 0.5);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-bacteria',
            'filterCutoff',
            2100,
        ]);
        handleMidiMessage(0, 74, 127);
        expect(mocks.updateDeviceParam.mock.calls.at(-1)?.slice(0, 4)).toEqual([
            'track-fx',
            'dev-bacteria',
            'filterCutoff',
            4000,
        ]);
        await vi.waitFor(() =>
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues.filterCutoff).toBe(4000)
        );
    });
});
