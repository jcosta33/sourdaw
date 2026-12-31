import * as Automerge from '@automerge/automerge';
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { defaultTrackState, markerStore, type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import * as commandUseCases from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { defaultExternalPluginParameterState, externalPluginParameterStore } from '#/modules/PluginHost/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';

import { renderWithOpenRows as render } from '../../../../__tests__/foldRows';
import { addAutomationLaneWithBaseValue } from '../../../helpers/addBuiltinAutomationLane';
import { getAutomationParameterOptions } from '../../../helpers/automationViewHelpers';
import { TrackAutomationSection } from '../TrackAutomationSection';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const TRACK_ID = 'space-bus';
const DEVICE_ID = 'dutch-oven-1';
const MISSING_PARAM_ID = 'decay_eq_2';
const MISSING_TARGET_ID = `${DEVICE_ID}:${MISSING_PARAM_ID}`;
const POPULATED_PARAM_ID = 'mix';
const POPULATED_TARGET_ID = `${DEVICE_ID}:${POPULATED_PARAM_ID}`;

function createSpaceBusDutchOvenTrack(): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Space Bus', kind: 'bus' }),
        automationMode: 'read',
        devices: [
            {
                id: DEVICE_ID,
                name: 'Proof Chamber',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues: {
                    fdn_damping_version: 2,
                    mix: 1,
                    decay: 0.78,
                    damping: 0.32,
                    predelay: 28,
                    size: 0.88,
                    mod_rate: 0.35,
                    mod_depth: 0.45,
                    diffusion: 0.82,
                    high_cut: 9500,
                    low_cut: 120,
                    width: 1.6,
                    shimmer: 1,
                    shimmer_amount: 0.18,
                },
            },
        ],
    };
}

function Inspector() {
    const state = useStore(trackStore, defaultTrackState);
    const track = state.tracks.find(({ id }) => id === TRACK_ID);
    if (!track) {
        throw new Error('Missing Space Bus track');
    }
    return <TrackAutomationSection track={track} />;
}

function readRoot() {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] }; automation: AutomationStoreState }>('root');
    if (!root) {
        throw new Error('Missing project document');
    }
    return { root: Automerge.toJS(root), heads: Automerge.getHeads(root) };
}

describe('Built-in automation lane missing base value reconciliation', () => {
    const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');

    beforeEach(async () => {
        fillAudioEngineToken();
        Object.assign(readAudioEngine().context, createMockAudioContext());
        initEngineDeviceCollaborators();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
            configurable: true,
            value: vi.fn(),
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Built-in automation lane missing base value reconciliation');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        commandUseCases.registerProductionCommandHandlers(
            getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true })
        );
        commandUseCases.clearUndoHistory();
        commandUseCases.resetActionReplayAuthority();
        commandUseCases.setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        markerStore.set({ markers: [], sections: [] });
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [createSpaceBusDutchOvenTrack()],
        });
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        commandUseCases.clearUndoHistory();
        commandUseCases.resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
        externalPluginParameterStore.set(defaultExternalPluginParameterState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        if (scrollIntoView) {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView);
        } else {
            Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
        }
    });

    it('seeds a missing built-in parameter default when adding a lane and undoes/redoes atomically', async () => {
        const track = trackStore.value!.tracks[0]!;
        expect(Object.hasOwn(track.devices[0]!.parameterValues, MISSING_PARAM_ID)).toBe(false);
        expect(
            getAutomationParameterOptions(TRACK_ID, track.devices).some((param) => param.id === MISSING_TARGET_ID)
        ).toBe(true);

        const initial = readRoot();
        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Decay EQ Mid' }));
        });

        const afterAdd = readRoot();
        const addedLane = afterAdd.root.automation.lanes.find((lane) => lane.parameterId === MISSING_TARGET_ID);
        expect(addedLane).toBeDefined();
        expect(afterAdd.root.tracks.tracks[0]!.devices[0]!.parameterValues[MISSING_PARAM_ID]).toBe(1);
        expect(trackStore.value!.tracks[0]!.devices[0]!.parameterValues[MISSING_PARAM_ID]).toBe(1);

        // Draw two distinct points onto the lane
        await act(() =>
            commandUseCases.executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId: addedLane!.id, beat: 0, value: 0.5, curve: 'step', tension: 0 },
            })
        );
        await act(() =>
            commandUseCases.executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId: addedLane!.id, beat: 2, value: 2.5, curve: 'step', tension: 0 },
            })
        );

        // Remove the two points, then verify one Undo removes both the lane and the minted key
        await act(() => commandUseCases.undo());
        await act(() => commandUseCases.undo());
        expect(readRoot().root.automation.lanes.find((lane) => lane.id === addedLane!.id)?.points).toEqual([]);

        await act(() => commandUseCases.undo());
        const afterUndo = readRoot();
        expect(afterUndo.root.automation.lanes).toEqual([]);
        expect(Object.hasOwn(afterUndo.root.tracks.tracks[0]!.devices[0]!.parameterValues, MISSING_PARAM_ID)).toBe(
            false
        );
        expect(afterUndo.root).toEqual(initial.root);

        // Single Redo restores both the minted key and the lane under the same laneId
        await act(() => commandUseCases.redo());
        const afterRedo = readRoot();
        expect(afterRedo.root.tracks.tracks[0]!.devices[0]!.parameterValues[MISSING_PARAM_ID]).toBe(1);
        expect(afterRedo.root.automation.lanes.map((lane) => lane.id)).toEqual([addedLane!.id]);
    });

    it('keeps a single addAutomationLane action when the parameter already has a base value', async () => {
        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Mix' }));
        });

        expect(trackStore.value!.tracks[0]!.devices[0]!.parameterValues[POPULATED_PARAM_ID]).toBe(1);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({
            action: { type: 'addAutomationLane', payload: { parameterId: POPULATED_TARGET_ID } },
        });

        await act(() => commandUseCases.undo());
        expect(automationStore.value?.lanes).toEqual([]);
        expect(trackStore.value!.tracks[0]!.devices[0]!.parameterValues[POPULATED_PARAM_ID]).toBe(1);
    });

    it('does not seed parameterValues when adding an external plugin lane', async () => {
        const externalInstanceId = 'ext-1';
        setTrackStoreState({
            ...defaultTrackState,
            selectedTrackId: TRACK_ID,
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'External Bus', kind: 'bus' }),
                    devices: [
                        {
                            id: 'ext-device-1',
                            name: 'External Reverb',
                            type: 'external-plugin',
                            externalInstanceId,
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                },
            ],
        });
        externalPluginParameterStore.set({
            byInstanceId: {
                [externalInstanceId]: {
                    engineAttached: true,
                    parameters: [
                        {
                            id: 42,
                            name: 'Decay',
                            value: 0.5,
                            defaultValue: 0.5,
                            minValue: 0,
                            maxValue: 1,
                            unit: '',
                            isAutomatable: true,
                            displayText: null,
                            stepCount: 0,
                            isList: false,
                            isReadOnly: false,
                        },
                    ],
                },
            },
        });

        render(<Inspector />);
        fireEvent.click(screen.getByRole('button', { name: 'Add automation lane' }));
        await act(async () => {
            fireEvent.click(screen.getByRole('menuitem', { name: 'Decay' }));
        });

        expect(automationStore.value?.lanes.map((lane) => lane.parameterId)).toEqual(['ext-device-1:42']);
        expect(trackStore.value!.tracks[0]!.devices[0]!.parameterValues).toEqual({});
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(undoHistoryStore.value?.past[0]).toMatchObject({
            action: { type: 'addAutomationLane', payload: { parameterId: 'ext-device-1:42' } },
        });
    });

    it('commits missing base value and lane through addAutomationLaneWithBaseValue and undoes atomically', async () => {
        const initial = readRoot();
        expect(Object.hasOwn(initial.root.tracks.tracks[0]!.devices[0]!.parameterValues, MISSING_PARAM_ID)).toBe(false);

        addAutomationLaneWithBaseValue(TRACK_ID, MISSING_TARGET_ID, 'Proof Chamber → Decay EQ Mid');

        await vi.waitFor(() => {
            expect(automationStore.value?.lanes.some((lane) => lane.parameterId === MISSING_TARGET_ID)).toBe(true);
        });

        const afterAdd = readRoot();
        expect(afterAdd.root.tracks.tracks[0]!.devices[0]!.parameterValues[MISSING_PARAM_ID]).toBe(1);
        expect(afterAdd.root.automation.lanes.map((lane) => lane.parameterId)).toEqual([MISSING_TARGET_ID]);

        await act(() => commandUseCases.undo());
        const afterUndo = readRoot();
        expect(afterUndo.root).toEqual(initial.root);
    });

    it('creates a send lane once and undoes and redoes it without changing routing', async () => {
        const source = {
            ...createTrack({ id: 'source', name: 'Guitar', kind: 'audio' }),
            sends: [{ busId: 'room', level: 0.4, preFader: false }],
        };
        const bus = createTrack({ id: 'room', name: 'Room', kind: 'bus' });
        setTrackStoreState({ ...defaultTrackState, tracks: [source, bus] });
        const option = getAutomationParameterOptions(source.id, []).find((candidate) => candidate.id === 'send:room');
        expect(option).toEqual({ id: 'send:room', name: 'Send: Room', min: 0, max: 1 });
        if (!option) {
            throw new Error('Missing send option');
        }

        addAutomationLaneWithBaseValue(source.id, option.id, option.name);
        await vi.waitFor(() => {
            expect(automationStore.value?.lanes).toHaveLength(1);
        });
        expect(automationStore.value?.lanes[0]).toMatchObject({
            trackId: source.id,
            parameterId: 'send:room',
            minValue: 0,
            maxValue: 1,
            points: [],
        });
        addAutomationLaneWithBaseValue(source.id, option.id, option.name);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await act(() => commandUseCases.undo());
        expect(automationStore.value?.lanes).toEqual([]);
        await act(() => commandUseCases.redo());
        expect(automationStore.value?.lanes).toHaveLength(1);
        expect(trackStore.value?.tracks.find((track) => track.id === source.id)?.sends).toEqual(source.sends);
    });

    it('records one undo step when adding a saved-parameter lane via addAutomationLaneWithBaseValue, undoing the lane alone', async () => {
        const initialGain = trackStore.value!.tracks[0]!.gain;
        const nextGain = initialGain - 0.3;
        await act(() =>
            commandUseCases.executeAppAction({
                type: 'setTrackGain',
                payload: { trackId: TRACK_ID, gain: nextGain, expectedGain: initialGain },
            })
        );
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        addAutomationLaneWithBaseValue(TRACK_ID, POPULATED_TARGET_ID, 'Mix');
        await vi.waitFor(() => {
            expect(automationStore.value?.lanes.some((lane) => lane.parameterId === POPULATED_TARGET_ID)).toBe(true);
        });

        expect(undoHistoryStore.value?.past).toHaveLength(2);

        await act(() => commandUseCases.undo());
        expect(automationStore.value?.lanes).toEqual([]);
        expect(trackStore.value!.tracks[0]!.gain).toBeCloseTo(nextGain);

        await act(() => commandUseCases.redo());
        expect(automationStore.value?.lanes.map((lane) => lane.parameterId)).toEqual([POPULATED_TARGET_ID]);
        expect(trackStore.value!.tracks[0]!.gain).toBeCloseTo(nextGain);
    });

    it('records one undo step when removing a lane with points from the track inspector, restoring lane and points on undo', async () => {
        addAutomationLaneWithBaseValue(TRACK_ID, POPULATED_TARGET_ID, 'Mix');
        await vi.waitFor(() => {
            expect(automationStore.value?.lanes.some((lane) => lane.parameterId === POPULATED_TARGET_ID)).toBe(true);
        });
        const laneId = automationStore.value!.lanes[0]!.id;

        await act(() =>
            commandUseCases.executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId, beat: 0, value: 0.2, curve: 'linear', tension: 0 },
            })
        );
        await act(() =>
            commandUseCases.executeAppAction({
                type: 'addAutomationPoint',
                payload: { laneId, beat: 4, value: 0.8, curve: 'linear', tension: 0 },
            })
        );
        const pointsBefore = structuredClone(automationStore.value!.lanes[0]!.points);
        expect(pointsBefore).toHaveLength(2);

        render(<Inspector />);
        const pastBeforeRemove = undoHistoryStore.value?.past.length ?? 0;
        fireEvent.click(screen.getByLabelText('Remove lane'));

        expect(automationStore.value?.lanes).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(pastBeforeRemove + 1);

        await act(() => commandUseCases.undo());
        const restoredLane = automationStore.value?.lanes.find((lane) => lane.id === laneId);
        expect(restoredLane).toBeDefined();
        expect(restoredLane?.points).toEqual(pointsBefore);

        await act(() => commandUseCases.redo());
        expect(automationStore.value?.lanes.some((lane) => lane.id === laneId)).toBe(false);
    });
});
