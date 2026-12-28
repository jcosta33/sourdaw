import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import { createMappedDeviceParameterGesture, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';
import { captureTouchAutomationRecordingAuthority } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, setActionHistoryMetadataPort } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { defaultMidiLearnState, midiLearnStore } from '../../stores/midiLearnStore';
import { createMappedDeviceParameterCoordinator } from '../midiLearn/createMappedDeviceParameterCoordinator';
import { handleMidiMessage } from '../midiLearn/handleMidiMessage';
import { type MidiLearnDependencies, setMidiLearnDependencies } from '../midiLearn/midiLearnDependencies';

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
}));

const unused = () => {
    throw new Error('Not part of a device-parameter mapping');
};

registerDeviceEnginePorts();

const beginMappedDeviceParameterGesture = createMappedDeviceParameterGesture({
    captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
    captureRecordingAuthority: captureTouchAutomationRecordingAuthority,
});

describe('a controller mapped to Gluten Amount', () => {
    beforeEach(async () => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('MIDI Gluten gesture');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: 'bus-1',
                        name: 'Drum Bus',
                        kind: 'bus',
                        devices: [
                            {
                                id: 'gluten-1',
                                name: 'Gluten',
                                type: 'gluten',
                                bypassed: false,
                                parameterValues: { amount: 50, threshold: -18, ratio: 4 },
                            },
                        ],
                    },
                ],
            }).tracks,
        });
        midiLearnStore.set({
            ...defaultMidiLearnState,
            mappings: [
                {
                    id: 'mapping-1',
                    channel: 0,
                    cc: 20,
                    targetType: 'deviceParam',
                    deviceId: 'gluten-1',
                    paramId: 'amount',
                    minValue: 0,
                    maxValue: 100,
                },
            ],
        });
        settlePendingProjectWritesAndCaptureRevision();
        const sample = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
        const dependencies: MidiLearnDependencies = {
            setDeviceParameter: sample,
            setTrackGainArrangement: unused,
            setTrackPanArrangement: unused,
            setFermenterMappedParam: unused,
            findFermenterDevice: unused,
            recordAutomationValue: unused,
            getTransportIsPlaying: unused,
            getTransportPlayheadPosition: unused,
            getAllTracks: unused,
            resolveDeviceParameterRange: unused,
            resolveFermenterParameterRange: unused,
        };
        setMidiLearnDependencies(dependencies);
    });

    afterEach(() => {
        midiLearnStore.set(defaultMidiLearnState);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set(defaultTrackState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('saves Threshold and Ratio with the Amount the controller sends', async () => {
        handleMidiMessage(0, 20, 127);

        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({
            amount: 50,
            threshold: -18,
            ratio: 4,
        });
        await vi.waitFor(() => {
            expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual({
                amount: 100,
                threshold: -40,
                ratio: 8,
            });
        });
    });
});
