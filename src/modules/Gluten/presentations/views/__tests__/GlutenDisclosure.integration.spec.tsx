import { type ReactNode } from 'react';

import { getObjectId } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, type Track, trackStore } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';
import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

import { glutenMeterStore, glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { resetGlutenForProject } from '../../../useCases/resetGlutenForProject';
import { selectGlutenFactoryPreset } from '../../../useCases/selectGlutenFactoryPreset';
import { GlutenPanel } from '../GlutenPanel';

const updateDeviceParam = vi.hoisted(() =>
    vi.fn<(trackId: string, deviceId: string, key: string, value: number) => void>()
);

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam,
}));

const GENTLE_GLUE_PARAMETERS = {
    style: 0,
    topology: 0,
    amount: 50,
    threshold: -12,
    ratio: 2,
    attack: 30,
    release: 300,
    knee: 10,
    makeup: 0,
    mix: 1,
    autoMakeup: 0,
    autoRelease: 1,
    range: 10,
    scHpfFreq: 80,
    scHpfEnabled: 1,
    thrust: 0,
    detection: 0,
    stereoMode: 0,
    stereoLink: 1,
    oversampling: 1,
    lookahead: 0,
    scLpfFreq: 20000,
    scLpfEnabled: 0,
    scEqFreq: 1000,
    scEqGain: 0,
    scEqQ: 1,
    scEqEnabled: 0,
    deltaListen: 0,
    gainMatchBypass: 0,
    extSidechain: 0,
    inputGain: 0,
    outputGain: 0,
    xfmrDrive: 1.2,
    allButtons: 0,
    limitMode: 0,
    recovery: 3,
    vcaType: 1,
    vcaCharacter: 0.003,
    feedForward: 0,
    jfetK3: 0.15,
    xfmrK2: 0,
    blendTopology: 1,
    blendAmount: 0,
};

const INIT_PARAMETERS = { ...GENTLE_GLUE_PARAMETERS, threshold: -18, ratio: 4, attack: 10, knee: 6, range: 15 };
const PROJECT_ID = 'gluten-disclosure-view';
const SESSION_KEY = 'sourdaw-undo-session';
type Root = { tracks: { tracks: Track[] } };

function expectRuntimePreset(parameters: Record<string, number>): void {
    expect(updateDeviceParam.mock.calls).toEqual(
        Object.entries(parameters).map(([key, value]) => ['track', 'a', key, value])
    );
    updateDeviceParam.mockClear();
}

function rawTrack(): Track {
    const track = getCrdtDoc<Root>('root')?.tracks.tracks[0];
    if (!track) {
        throw new Error('Expected the committed Gluten track');
    }
    return track;
}

// The attributes by which the app knows a device window. The window itself belongs to WorkspaceShell, whose spec
// covers closing it.
function DeviceWindow({ children }: { children: ReactNode }) {
    return (
        <div role="dialog" aria-label="Gluten" aria-modal="false" data-device-editor="" tabIndex={-1}>
            {children}
        </div>
    );
}

function registerHandlers(): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

function selectPresetRow(name: string): HTMLElement {
    const search = screen.getByLabelText('Search Gluten presets');
    fireEvent.change(search, { target: { value: name } });
    const preset = screen.getByRole('button', { name: new RegExp(name) });
    preset.focus();
    fireEvent.click(preset);
    return preset;
}

function openPresets(): void {
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
}

function expectPatchName(name: string): void {
    const slot = screen.getByRole('group', { name: 'Preset' });
    expect(slot.querySelector('[aria-live]')).toHaveTextContent(name);
}

function openSection(name: string): void {
    const sections = within(screen.getByRole('tablist', { name: 'Gluten editor sections' }));
    const choice = sections.getByRole('tab', { name });
    fireEvent.click(choice);
    expect(choice).toHaveAttribute('aria-selected', 'true');
}

const SECTION_CONTROLS = [
    {
        name: 'Dynamics',
        sliders: ['Amount', 'Range'],
        buttons: ['Auto release', 'Auto gain'],
    },
    { name: 'Detector', sliders: [], buttons: ['RMS', 'PEAK', 'Thrust off', 'Thrust med', 'Thrust loud'] },
    {
        name: 'Sidechain',
        sliders: ['SC HPF', 'SC LPF', 'SC EQ', 'EQ Gain', 'EQ Q'],
        buttons: ['HPF', 'LPF', 'SC EQ', 'Ext SC'],
    },
    { name: 'Routing', sliders: ['Link'], buttons: ['stereo', 'mid', 'side', 'Dual mono'] },
    {
        name: 'Advanced',
        sliders: ['Look', 'Color', 'VCA type'],
        buttons: ['1×', '2×', '4×', 'Feedback', 'Feed forward'],
    },
] as const;

describe('Gluten complete editor through the real project action', () => {
    const notify = vi.fn<(notification: NotifyPayload) => void>();
    const notificationBus = createEventBus<{
        'ui.notify': NotifyPayload;
        'ui.confirm': ConfirmPayload;
        'ui.prompt': PromptPayload;
    }>();
    let unsubscribeNotifications: () => void;

    beforeEach(async () => {
        resetGlutenForProject();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        updateDeviceParam.mockClear();
        notify.mockClear();
        clearUndoHistory();
        sessionStorage.removeItem(SESSION_KEY);
        configureAutomergeStoragePort(null);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        unsubscribeNotifications = notificationBus.on('ui.notify', notify);
        setNotificationEventBus(notificationBus);
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority(PROJECT_ID);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerHandlers();
        glutenStore.set({});
        glutenMeterStore.set({});
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
                    {
                        id: 'track',
                        name: 'Compressor',
                        kind: 'audio',
                        devices: [
                            {
                                id: 'a',
                                name: 'Gluten A',
                                type: 'gluten',
                                bypassed: false,
                                parameterValues: {
                                    style: 1,
                                    topology: 0,
                                    amount: 50,
                                    threshold: -27,
                                    ratio: 3,
                                    makeup: 5,
                                    mix: 0.63,
                                },
                            },
                            {
                                id: 'b',
                                name: 'Gluten B',
                                type: 'gluten',
                                bypassed: false,
                                parameterValues: { threshold: -43, ratio: 6 },
                            },
                        ],
                    },
                ],
            }).tracks,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        resetGlutenForProject();
        unsubscribeNotifications();
        cleanup();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        glutenStore.set({});
        glutenMeterStore.set({});
        clearUndoHistory();
        sessionStorage.removeItem(SESSION_KEY);
    });

    it('undoes and redoes Gentle Glue as one edit on the still-mounted panel', async () => {
        render(<GlutenPanel deviceId="a" />);
        const deviceState = { version: 1, data: { sentinel: 'Keep this' } };
        await act(() =>
            executeUserAppAction({ type: 'setDeviceState', payload: { deviceId: 'a', state: deviceState } })
        );
        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: 'a',
                    state: { version: 1, data: { ...deviceState.data, disclosureTier: 'shape' } },
                },
            });
        });
        const deviceStateWithDisclosure = { version: 1, data: { ...deviceState.data, disclosureTier: 'shape' } };
        await act(() => executeUserAppAction({ type: 'renameTrack', payload: { trackId: 'track', name: 'Drums' } }));
        const before = structuredClone(rawTrack());
        const beforeParameters = before.devices[0]!.parameterValues;
        expect(before.name).toBe('Drums');
        expect(before.devices[0]?.deviceState).toEqual(deviceStateWithDisclosure);
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        const ratio = screen.getByRole('slider', { name: 'Ratio' });
        const attack = screen.getByRole('slider', { name: 'Attack' });
        const knee = screen.getByRole('slider', { name: 'Knee' });
        expect(threshold).toHaveAttribute('aria-valuenow', '-27');
        expect(ratio).toHaveAttribute('aria-valuenow', '3');
        expect(attack).toHaveAttribute('aria-valuenow', '10');
        expect(knee).toHaveAttribute('aria-valuenow', '6');
        openPresets();
        const preset = selectPresetRow('Gentle Glue');

        await waitFor(() => expectPatchName('Gentle Glue'));
        const after = structuredClone(rawTrack());
        expect(after.devices[0]!.parameterValues).toEqual(GENTLE_GLUE_PARAMETERS);
        expect(after.devices[0]?.deviceState).toEqual({
            version: 1,
            data: { ...deviceStateWithDisclosure.data, presetName: 'Gentle Glue' },
        });
        expect(after.devices[1]).toEqual(before.devices[1]);
        expect(threshold).toHaveAttribute('aria-valuenow', '-12');
        expect(ratio).toHaveAttribute('aria-valuenow', '2');
        expect(attack).toHaveAttribute('aria-valuenow', '30');
        expect(knee).toHaveAttribute('aria-valuenow', '10');
        expect(preset).toHaveFocus();
        expect(preset).toHaveAttribute('aria-pressed', 'true');
        expectRuntimePreset(GENTLE_GLUE_PARAMETERS);
        expect(undoHistoryStore.value?.past).toMatchObject([
            { action: { type: 'renameTrack' } },
            {
                label: 'Load Gentle Glue',
                action: { type: 'setGlutenFactoryPreset', payload: { presetId: 'glue-gentle' } },
            },
        ]);
        flushAutomergeStorageWrites();
        stampSessionUndoWitness();
        expect(sessionStorage.getItem(SESSION_KEY)).toContain('setGlutenFactoryPreset');
        registerHandlers();
        expect(undoHistoryStore.value?.past).toHaveLength(2);

        await act(() => undo());
        expect(rawTrack()).toEqual(before);
        expect(trackStore.value?.tracks[0]?.devices).toEqual(before.devices);
        expect(threshold).toHaveAttribute('aria-valuenow', '-27');
        expect(ratio).toHaveAttribute('aria-valuenow', '3');
        expect(attack).toHaveAttribute('aria-valuenow', '10');
        expect(knee).toHaveAttribute('aria-valuenow', '6');
        expectPatchName('Init');
        expect(preset).toHaveFocus();
        expect(preset).toHaveAttribute('aria-pressed', 'false');
        expectRuntimePreset({ ...INIT_PARAMETERS, ...beforeParameters });
        flushAutomergeStorageWrites();
        stampSessionUndoWitness();
        registerHandlers();
        expect(undoHistoryStore.value?.future).toHaveLength(1);

        await act(() => redo());
        expect(rawTrack()).toEqual(after);
        expect(trackStore.value?.tracks[0]?.devices).toEqual(after.devices);
        expect(threshold).toHaveAttribute('aria-valuenow', '-12');
        expect(ratio).toHaveAttribute('aria-valuenow', '2');
        expect(attack).toHaveAttribute('aria-valuenow', '30');
        expect(knee).toHaveAttribute('aria-valuenow', '10');
        expectPatchName('Gentle Glue');
        expect(preset).toHaveFocus();
        expect(preset).toHaveAttribute('aria-pressed', 'true');
        expectRuntimePreset(GENTLE_GLUE_PARAMETERS);
    });

    it('moves two presets on two quick presses of Next preset, each its own undo step', async () => {
        render(<GlutenPanel deviceId="a" />);
        const before = structuredClone(rawTrack());
        const next = screen.getByRole('button', { name: 'Next preset' });

        fireEvent.click(next);
        fireEvent.click(next);

        await waitFor(() => expectPatchName('Gentle Glue'));
        expect(rawTrack().devices[0]!.parameterValues).toEqual(GENTLE_GLUE_PARAMETERS);
        expect(undoHistoryStore.value?.past).toMatchObject([{ label: 'Load Bus Glue' }, { label: 'Load Gentle Glue' }]);
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        expect(notify).not.toHaveBeenCalled();

        await act(() => undo());
        // Bus Glue carries the initial patch's numbers.
        expect(rawTrack().devices[0]!.parameterValues).toEqual(INIT_PARAMETERS);
        await act(() => undo());
        expect(rawTrack()).toEqual(before);
    });

    it('keeps a live Threshold preview through an unrelated writing undo on the same device', async () => {
        render(<GlutenPanel deviceId="a" />);
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        expect(threshold).toHaveAttribute('aria-valuenow', '-27');

        await act(() =>
            executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: 'a', paramId: 'attack', value: 25 },
            })
        );
        await act(async () => {
            setGlutenParamWithAudio('a', 'threshold', -9, true);
            await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
        });
        expect(threshold).toHaveAttribute('aria-valuenow', '-9');
        expect(updateDeviceParam).toHaveBeenLastCalledWith('track', 'a', 'threshold', -9);

        await act(() => undo());

        expect(rawTrack().devices[0]?.parameterValues.attack).toBeUndefined();
        expect(rawTrack().devices[0]?.parameterValues.threshold).toBe(-27);
        expect(threshold).toHaveAttribute('aria-valuenow', '-9');
        expect(updateDeviceParam.mock.calls.findLast(([, , key]) => key === 'threshold')).toEqual([
            'track',
            'a',
            'threshold',
            -9,
        ]);

        act(() => {
            setGlutenParamWithAudio('a', 'threshold', -9);
        });
        await waitFor(() => {
            expect(rawTrack().devices[0]?.parameterValues.threshold).toBe(-9);
        });
        expect(threshold).toHaveAttribute('aria-valuenow', '-9');
        expect(updateDeviceParam.mock.calls.findLast(([, , key]) => key === 'threshold')).toEqual([
            'track',
            'a',
            'threshold',
            -9,
        ]);
    });

    it.each([
        ['Delta', 'deltaListen'],
        ['Match', 'gainMatchBypass'],
    ])('switches %s on and off from its key and writes each to the project', async (name, paramKey) => {
        render(<GlutenPanel deviceId="a" />);
        const key = screen.getByRole('button', { name });
        expect(key).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(key);

        await vi.waitFor(() => expect(rawTrack().devices[0]!.parameterValues[paramKey]).toBe(1));
        await vi.waitFor(() => expect(key).toHaveAttribute('aria-pressed', 'true'));

        fireEvent.click(key);

        await vi.waitFor(() => expect(rawTrack().devices[0]!.parameterValues[paramKey]).toBe(0));
        await vi.waitFor(() => expect(key).toHaveAttribute('aria-pressed', 'false'));
    });

    it('commits an equal explicit Bus Glue pick as a preset name edit and undoes it to Init', async () => {
        const project = trackStore.value!;
        const track = project.tracks[0]!;
        const devices = [{ ...track.devices[0]!, parameterValues: INIT_PARAMETERS }, ...track.devices.slice(1)];
        trackStore.set({ ...project, tracks: [{ ...track, devices }] });
        flushAutomergeStorageWrites();
        const before = structuredClone(rawTrack());
        render(<GlutenPanel deviceId="a" />);
        expectPatchName('Init');
        openPresets();
        const preset = selectPresetRow('Bus Glue');
        await waitFor(() => expectPatchName('Bus Glue'));
        expect(rawTrack().devices[0]?.parameterValues).toEqual(before.devices[0]?.parameterValues);
        expect(rawTrack().devices[0]?.deviceState).toEqual({ version: 1, data: { presetName: 'Bus Glue' } });
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(preset).toHaveFocus();
        expectRuntimePreset(INIT_PARAMETERS);

        await act(() => undo());
        expect(rawTrack()).toEqual(before);
        await waitFor(() => expectPatchName('Init'));
        expectRuntimePreset(INIT_PARAMETERS);
        expect(undoHistoryStore.value?.past).toEqual([]);
    });

    it('refuses a frozen owner before project, history, or runtime changes', async () => {
        const project = trackStore.value!;
        trackStore.set({ ...project, tracks: [{ ...project.tracks[0]!, frozen: true }] });
        flushAutomergeStorageWrites();
        const before = structuredClone(rawTrack());
        render(<GlutenPanel deviceId="a" />);
        openPresets();
        await act(async () => {
            selectPresetRow('Gentle Glue');
        });
        expect(rawTrack()).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expectPatchName('Init');
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    it('warns when the addressed device is missing and preserves the project and redo history', async () => {
        await executeUserAppAction({ type: 'renameTrack', payload: { trackId: 'track', name: 'Drums' } });
        await undo();
        flushAutomergeStorageWrites();
        const before = structuredClone(rawTrack());
        const history = structuredClone(undoHistoryStore.value);
        expect(history?.future).toHaveLength(1);
        const witness = captureDurableDocumentWitness();

        await selectGlutenFactoryPreset('removed-gluten', 'glue-gentle');

        expect(notify).toHaveBeenCalledExactlyOnceWith({
            message: 'Could not load the preset. The Gluten device is no longer editable.',
            level: 'warning',
            action: undefined,
        });
        expect(captureDurableDocumentWitness()).toBe(witness);
        expect(rawTrack()).toEqual(before);
        expect(trackStore.value?.tracks[0]).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    it('warns when runtime delivery and recovery both fail after the preset commits', async () => {
        const before = structuredClone(rawTrack());
        const [device, neighbor] = before.devices;
        if (!device || !neighbor) {
            throw new Error('Expected both Gluten devices');
        }
        updateDeviceParam.mockImplementation(() => {
            throw new Error('Runtime delivery unavailable');
        });
        try {
            await selectGlutenFactoryPreset('a', 'glue-gentle');

            expect(updateDeviceParam.mock.calls).toEqual([
                ['track', 'a', 'style', 0],
                ['track', 'a', 'style', 0],
            ]);
            expect(notify).toHaveBeenCalledExactlyOnceWith({
                message: 'Gentle Glue was saved, but Gluten could not finish applying it.',
                level: 'warning',
                action: undefined,
            });
            const after = {
                ...before,
                devices: [
                    {
                        ...device,
                        parameterValues: GENTLE_GLUE_PARAMETERS,
                        deviceState: { version: 1, data: { presetName: 'Gentle Glue' } },
                    },
                    neighbor,
                ],
            };
            expect(rawTrack()).toEqual(after);
            expect(trackStore.value?.tracks[0]).toEqual(after);
            expect(undoHistoryStore.value?.past).toMatchObject([
                { label: 'Load Gentle Glue', action: { type: 'setGlutenFactoryPreset' } },
            ]);
            expect(undoHistoryStore.value?.future).toEqual([]);
        } finally {
            updateDeviceParam.mockReset();
        }

        await undo();
        expect(rawTrack()).toEqual(before);
        expect(trackStore.value?.tracks[0]).toEqual(before);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expectRuntimePreset({ ...INIT_PARAMETERS, ...device.parameterValues });
    });

    it('refuses a queued load if the same-valued owner is replaced before admission', async () => {
        const original = rawTrack().devices[0]!;
        const replacement = structuredClone(original);
        const snapshotEntered = Promise.withResolvers<object>();
        const releaseSnapshot = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async (transaction) => {
            snapshotEntered.resolve(transaction);
            await releaseSnapshot.promise;
        });
        const snapshotTransaction = await snapshotEntered.promise;
        const selection = selectGlutenFactoryPreset('a', 'glue-gentle');
        try {
            mutateCrdtDoc<Root>({
                id: 'root',
                snapshotTransaction,
                changeFn: (document) => {
                    document.tracks.tracks[0]!.devices.splice(0, 1, replacement);
                },
            });
        } finally {
            releaseSnapshot.resolve();
        }
        await snapshot;
        await selection;
        const current = rawTrack().devices[0]!;
        expect(current).toEqual(replacement);
        expect(getObjectId(current)).not.toBe(getObjectId(original));
        expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(replacement);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    it('does not send a committed preset to a device replaced before runtime delivery', async () => {
        const original = rawTrack().devices[0]!;
        let published = false;
        const unsubscribe = undoHistoryStore.subscribe((history) => {
            const entry = history?.past.at(-1);
            if (published || entry?.kind !== 'action' || entry.action.type !== 'setGlutenFactoryPreset') {
                return;
            }
            published = true;
            const replacement = structuredClone(rawTrack().devices[0]!);
            expect(replacement.parameterValues).toEqual(GENTLE_GLUE_PARAMETERS);
            mutateCrdtDoc<Root>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks[0]!.devices.splice(0, 1, replacement);
                },
            });
        });
        try {
            await selectGlutenFactoryPreset('a', 'glue-gentle');
        } finally {
            unsubscribe();
        }
        expect(published).toBe(true);
        const current = rawTrack().devices[0]!;
        expect(current.parameterValues).toEqual(GENTLE_GLUE_PARAMETERS);
        expect(getObjectId(current)).not.toBe(getObjectId(original));
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    async function renderWithSavedStage(
        blend: { blendTopology: number; blendAmount: number },
        options?: { wrapper: typeof DeviceWindow }
    ): Promise<void> {
        for (const [paramId, value] of Object.entries(blend)) {
            await executeUserAppAction({ type: 'setDeviceParameter', payload: { deviceId: 'a', paramId, value } });
        }
        clearUndoHistory();
        render(<GlutenPanel deviceId="a" />, options);
    }

    function savedStage(): Record<string, unknown> {
        const { blendTopology, blendAmount } = rawTrack().devices[0]!.parameterValues;
        return { blendTopology, blendAmount };
    }

    function thenInto(): HTMLElement {
        return screen.getByRole('combobox', { name: 'Then into' });
    }

    it('brings in a second stage as one edit that one undo takes back', async () => {
        await renderWithSavedStage({ blendTopology: 1, blendAmount: 0 });

        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: 'fet' } });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 2, blendAmount: 1 }));
        expect(thenInto()).toHaveDisplayValue('FET');
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveAttribute('aria-valuenow', '100');
        expect(undoHistoryStore.value?.past.map((entry) => entry.groupLabel)).toEqual([
            'Set Gluten second stage',
            'Set Gluten second stage',
        ]);
        expect(new Set(undoHistoryStore.value?.past.map((entry) => entry.groupId)).size).toBe(1);

        await act(() => undo());

        expect(savedStage()).toEqual({ blendTopology: 1, blendAmount: 0 });
        expect(thenInto()).toHaveDisplayValue('Nothing');
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    async function raiseStageInDeviceWindow(): Promise<void> {
        await renderWithSavedStage({ blendTopology: 1, blendAmount: 0 }, { wrapper: DeviceWindow });
        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: 'fet' } });
        });
        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 2, blendAmount: 1 }));
    }

    it('hands the focus to the device window when an undo takes the focused amount away', async () => {
        await raiseStageInDeviceWindow();
        screen.getByRole('spinbutton', { name: 'Second stage amount' }).focus();

        await act(() => undo());

        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();
        expect(screen.getByRole('dialog', { name: 'Gluten' })).toHaveFocus();
        // The check the window's keyboard undo and redo make on the focused element.
        expect(isDeviceEditorControlTarget(document.activeElement)).toBe(true);
    });

    it('leaves the focus where it is when an undo takes away an amount that does not hold it', async () => {
        await raiseStageInDeviceWindow();
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        threshold.focus();
        // React puts the focus back on a control that outlives the change, so the end state alone would not show the
        // window having taken it.
        const windowTookFocus = vi.fn();
        screen.getByRole('dialog', { name: 'Gluten' }).addEventListener('focus', windowTookFocus);

        await act(() => undo());

        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();
        expect(windowTookFocus).not.toHaveBeenCalled();
        expect(threshold).toHaveFocus();
    });

    // FET comes in as the first stage from its card, or as the second from the menu. Either way its own group of
    // controls appears, and undo takes the group away again.
    const WAYS_TO_BRING_IN_FET = [
        {
            stage: 'first',
            groupName: 'Primary — FET',
            choose: () => fireEvent.click(screen.getByRole('button', { name: 'FET' })),
            saved: { topology: 2 },
        },
        {
            stage: 'second',
            groupName: 'Stage two — FET',
            choose: () => fireEvent.change(thenInto(), { target: { value: 'fet' } }),
            saved: { blendTopology: 2 },
        },
    ];

    async function bringInFetInDeviceWindow({ choose, saved }: (typeof WAYS_TO_BRING_IN_FET)[number]): Promise<void> {
        await renderWithSavedStage({ blendTopology: 1, blendAmount: 0 }, { wrapper: DeviceWindow });
        openSection('Advanced');
        await act(async () => {
            choose();
        });
        await waitFor(() => expect(rawTrack().devices[0]!.parameterValues).toMatchObject(saved));
    }

    it.each(WAYS_TO_BRING_IN_FET)(
        'hands the focus to the device window when an undo takes away the focused $stage stage’s controls',
        async (way) => {
            await bringInFetInDeviceWindow(way);
            within(screen.getByRole('group', { name: way.groupName }))
                .getByRole('slider', { name: 'Input' })
                .focus();

            await act(() => undo());

            expect(screen.queryByRole('group', { name: way.groupName })).toBeNull();
            expect(screen.getByRole('dialog', { name: 'Gluten' })).toHaveFocus();
            // The check the window's keyboard undo and redo make on the focused element.
            expect(isDeviceEditorControlTarget(document.activeElement)).toBe(true);
        }
    );

    it.each(WAYS_TO_BRING_IN_FET)(
        'leaves the focus where it is when an undo takes away $stage stage controls that do not hold it',
        async (way) => {
            await bringInFetInDeviceWindow(way);
            const threshold = screen.getByRole('slider', { name: 'Threshold' });
            threshold.focus();
            // React puts the focus back on a control that outlives the change, so the window is watched as well.
            const windowTookFocus = vi.fn();
            screen.getByRole('dialog', { name: 'Gluten' }).addEventListener('focus', windowTookFocus);

            await act(() => undo());

            expect(screen.queryByRole('group', { name: way.groupName })).toBeNull();
            expect(windowTookFocus).not.toHaveBeenCalled();
            expect(threshold).toHaveFocus();
        }
    );

    it('shows a saved type at 0% as Nothing and writes nothing on opening', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0 });

        expect(thenInto()).toHaveDisplayValue('Nothing');
        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0 });
    });

    it('changes only the type while the active second stage is up, retaining its amount', async () => {
        await renderWithSavedStage({ blendTopology: 2, blendAmount: 0.4 });

        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: 'diode' } });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.4 }));
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveAttribute('aria-valuenow', '40');
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('brings a skipped second stage back at 100% as one edit that one undo takes back', async () => {
        await renderWithSavedStage({ blendTopology: 0, blendAmount: 0.4 });
        expect(thenInto()).toHaveDisplayValue('Nothing');
        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();

        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: 'fet' } });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 2, blendAmount: 1 }));
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveAttribute('aria-valuenow', '100');
        expect(undoHistoryStore.value?.past.map((entry) => entry.groupLabel)).toEqual([
            'Set Gluten second stage',
            'Set Gluten second stage',
        ]);
        expect(new Set(undoHistoryStore.value?.past.map((entry) => entry.groupId)).size).toBe(1);

        await act(() => undo());

        expect(savedStage()).toEqual({ blendTopology: 0, blendAmount: 0.4 });
        expect(thenInto()).toHaveDisplayValue('Nothing');
        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();
    });

    it('takes the second stage out at Nothing and keeps its type', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });

        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: '' } });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0 }));
        expect(thenInto()).toHaveDisplayValue('Nothing');
    });

    it('sets the second stage’s amount from the field beside the menu', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });

        await act(async () => {
            fireEvent.keyDown(screen.getByRole('spinbutton', { name: 'Second stage amount' }), { key: 'ArrowDown' });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.39 }));
    });

    /** Press the amount field and move up or down, one percent for every two pixels. */
    function dragAmount(...heights: number[]): HTMLElement {
        const field = screen.getByRole('spinbutton', { name: 'Second stage amount' });
        fireEvent.pointerDown(field, { button: 0, pointerId: 1, clientY: 100 });
        for (const clientY of heights) {
            fireEvent.pointerMove(field, { pointerId: 1, clientY });
        }
        return field;
    }

    function heardAmounts(): number[] {
        return updateDeviceParam.mock.calls.flatMap(([, , key, value]) => (key === 'blendAmount' ? [value] : []));
    }

    async function nextFrame(): Promise<void> {
        await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    }

    it('plays the amount while it is dragged and writes it once, as one undo step', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        updateDeviceParam.mockClear();

        const field = dragAmount(80);
        await nextFrame();
        expect(heardAmounts()).toEqual([0.5]);
        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.4 });

        fireEvent.pointerMove(field, { pointerId: 1, clientY: 60 });
        await nextFrame();
        await act(async () => {
            fireEvent.pointerUp(field, { pointerId: 1 });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.6 }));
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expect(heardAmounts().at(-1)).toBe(0.6);
        expect(field).toHaveAttribute('aria-valuenow', '60');

        await act(() => undo());
        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.4 });
    });

    it('leaves engine, panel and project on the old amount when a drag is interrupted', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        updateDeviceParam.mockClear();

        const field = dragAmount(80);
        await nextFrame();
        fireEvent.pointerCancel(field, { pointerId: 1 });

        // At once, with no frame between.
        expect(heardAmounts()).toEqual([0.5, 0.4]);
        await nextFrame();
        expect(heardAmounts()).toEqual([0.5, 0.4]);
        expect(glutenStore.value?.a?.patch.blendAmount).toBe(0.4);
        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.4 });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('leaves the engine on the saved amount when a drag ends where it began', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        updateDeviceParam.mockClear();

        const field = dragAmount(80);
        await nextFrame();
        // Back to the start and released before a frame: the last preview is still waiting.
        fireEvent.pointerMove(field, { pointerId: 1, clientY: 100 });
        await act(async () => {
            fireEvent.pointerUp(field, { pointerId: 1 });
        });
        await nextFrame();

        expect(heardAmounts().at(-1)).toBe(0.4);
        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.4 });
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    function panelAmount(): number | undefined {
        return glutenStore.value?.a?.patch.blendAmount;
    }

    async function release(field: HTMLElement): Promise<void> {
        await act(async () => {
            fireEvent.pointerUp(field, { pointerId: 1 });
        });
    }

    it('leaves the stage off when Nothing is chosen while the amount is held', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        updateDeviceParam.mockClear();

        const field = dragAmount(80);
        await nextFrame();
        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: '' } });
        });
        await nextFrame();
        fireEvent.pointerMove(field, { pointerId: 1, clientY: 60 });
        await release(field);
        await nextFrame();

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0 }));
        // The engine may hear the saved 0 again once the write settles, but never the held 0.5.
        const [held, ...after] = updateDeviceParam.mock.calls.filter(([, , key]) => key === 'blendAmount');
        expect(held).toEqual(['track', 'a', 'blendAmount', 0.5]);
        expect(after.length).toBeGreaterThan(0);
        expect(after.length).toBeLessThanOrEqual(2);
        expect(after).toEqual(after.map(() => ['track', 'a', 'blendAmount', 0]));
        expect(panelAmount()).toBe(0);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('keeps an undone raise undone while the amount is still held', async () => {
        await renderWithSavedStage({ blendTopology: 1, blendAmount: 0 });
        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: 'fet' } });
        });
        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 2, blendAmount: 1 }));
        updateDeviceParam.mockClear();

        const field = dragAmount(120);
        await nextFrame();
        await act(() => undo());
        fireEvent.pointerMove(field, { pointerId: 1, clientY: 140 });
        await release(field);
        await nextFrame();

        expect(savedStage()).toEqual({ blendTopology: 1, blendAmount: 0 });
        expect(panelAmount()).toBe(0);
        expect(heardAmounts().at(-1)).toBe(0);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it.each<[string, (field: HTMLElement) => void]>([
        ['cancelled', (field) => fireEvent.pointerCancel(field, { pointerId: 1 })],
        ['released', (field) => fireEvent.pointerUp(field, { pointerId: 1 })],
    ])('returns to the project’s amount when an undone drag is then %s', async (_ending, end) => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        await release(dragAmount(80));
        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.5 }));

        const field = dragAmount(80);
        await nextFrame();
        await act(() => undo());
        updateDeviceParam.mockClear();
        fireEvent.pointerMove(field, { pointerId: 1, clientY: 40 });
        await nextFrame();
        await act(async () => {
            end(field);
        });
        await nextFrame();

        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.4 });
        expect(panelAmount()).toBe(0.4);
        expect(heardAmounts().filter((amount) => amount !== 0.4)).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it.each<[string, number[]]>([
        ['moved only sideways', [100]],
        ['taken up and back', [80, 100]],
    ])('writes nothing and keeps a saved fraction when the press is %s', async (_gesture, heights) => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.374 });
        updateDeviceParam.mockClear();

        const field = dragAmount(...heights);
        await release(field);
        await nextFrame();

        expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.374 });
        expect(panelAmount()).toBe(0.374);
        expect(heardAmounts().filter((amount) => amount !== 0.374)).toEqual([]);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it('returns the engine at once when the tab is hidden and no frame will come', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        const field = dragAmount(80);
        await nextFrame();
        updateDeviceParam.mockClear();
        vi.stubGlobal('requestAnimationFrame', () => 0);
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        onTestFinished(() => {
            visibility.mockRestore();
            vi.unstubAllGlobals();
        });

        fireEvent.pointerMove(field, { pointerId: 1, clientY: 60 });
        fireEvent(document, new Event('visibilitychange'));

        expect(heardAmounts()).toEqual([0.4]);
        expect(panelAmount()).toBe(0.4);
    });

    it('returns the engine at once when the panel closes mid-drag', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });
        dragAmount(80);
        await nextFrame();
        updateDeviceParam.mockClear();

        cleanup();

        expect(heardAmounts()).toEqual([0.4]);
        expect(panelAmount()).toBe(0.4);
        expect(undoHistoryStore.value?.past).toHaveLength(0);
    });

    it.each<[string, (field: HTMLElement) => void]>([
        ['dragged to the bottom', (field) => fireEvent.pointerUp(field, { pointerId: 1 })],
        ['stepped down from 1%', (field) => fireEvent.keyDown(field, { key: 'ArrowDown', shiftKey: true })],
    ])('keeps the amount at 1% or more when it is %s', async (_gesture, finish) => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });

        const field = dragAmount(900);
        await act(async () => {
            fireEvent.pointerUp(field, { pointerId: 1 });
        });
        await act(async () => {
            finish(field);
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 0.01 }));
        expect(field).toBeInTheDocument();
        expect(undoHistoryStore.value?.past).toHaveLength(1);
    });

    it('puts the amount back to 100% on a double click', async () => {
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });

        await act(async () => {
            fireEvent.doubleClick(screen.getByRole('spinbutton', { name: 'Second stage amount' }));
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: 1 }));
    });

    it('writes the declared maximum at the top of the amount field and the declared minimum at Nothing', async () => {
        const declared = getPluginById('gluten')?.parameters.find((parameter) => parameter.id === 'blendAmount');
        if (!declared) {
            throw new Error('Expected Gluten to declare blendAmount');
        }
        await renderWithSavedStage({ blendTopology: 3, blendAmount: 0.4 });

        await release(dragAmount(-900));

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: declared.maxValue }));
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveAttribute('aria-valuenow', '100');

        await act(async () => {
            fireEvent.change(thenInto(), { target: { value: '' } });
        });

        await waitFor(() => expect(savedStage()).toEqual({ blendTopology: 3, blendAmount: declared.minValue }));
    });

    it('makes all control groups reachable while retaining the primary controls and values', () => {
        render(<GlutenPanel deviceId="a" />);
        const primary = within(screen.getByRole('region', { name: 'Compressor controls' }));
        const types = within(screen.getByRole('group', { name: 'Primary topology' }));
        for (const name of ['VCA', 'Opto', 'FET', 'Diode']) {
            expect(types.getByRole('button', { name })).toBeVisible();
        }
        const styles = within(screen.getByRole('group', { name: 'Compressor style' }));
        for (const name of ['Glue', 'Punch', 'Smooth', 'Pump']) {
            expect(styles.getByRole('button', { name })).toBeVisible();
        }
        expect(screen.getByRole('combobox', { name: 'Then into' })).toBeVisible();
        const curve = within(screen.getByRole('region', { name: 'Curve' }));
        const threshold = curve.getByRole('slider', { name: 'Threshold' });

        for (const { name, sliders, buttons } of SECTION_CONTROLS) {
            openSection(name);
            const task = within(screen.getByRole('tabpanel', { name }));
            for (const slider of sliders) {
                expect(task.getByRole('slider', { name: slider })).toBeVisible();
            }
            for (const button of buttons) {
                expect(task.getByRole('button', { name: button })).toBeVisible();
            }
            for (const key of ['Delta', 'Match']) {
                expect(screen.getByRole('button', { name: key })).toBeVisible();
            }
            for (const label of ['Ratio', 'Knee']) {
                expect(curve.getByRole('slider', { name: label })).toBeVisible();
            }
            for (const label of ['Attack', 'Release', 'Makeup', 'Mix']) {
                expect(primary.getByRole('slider', { name: label })).toBeVisible();
            }
            expect(curve.getByRole('slider', { name: 'Threshold' })).toBe(threshold);
            expect(threshold).toHaveAttribute('aria-valuenow', '-27');
            expect(screen.getByRole('meter', { name: 'Init gain reduction meter' })).toBeVisible();
            expectPatchName('Init');
        }

        openPresets();
        expect(screen.getByRole('searchbox', { name: 'Search Gluten presets' })).toBeVisible();
        expect(screen.getByRole('button', { name: /Bus Glue/ })).toBeVisible();
        expect(curve.getByRole('slider', { name: 'Threshold' })).toBe(threshold);
    });

    it('opens the complete editor with no saved disclosure and navigates without a project edit', () => {
        render(
            <>
                <section aria-label="Gluten A">
                    <GlutenPanel deviceId="a" />
                </section>
                <section aria-label="Gluten B">
                    <GlutenPanel deviceId="b" />
                </section>
            </>
        );
        const editor = within(screen.getByLabelText('Gluten A'));
        const peer = within(screen.getByLabelText('Gluten B'));
        const before = structuredClone(rawTrack());
        const witness = captureDurableDocumentWitness();
        const history = structuredClone(undoHistoryStore.value);
        const session = structuredClone(glutenStore.value);
        expect(before.devices[0]?.deviceState).toBeUndefined();
        expect(editor.getByRole('slider', { name: 'Attack' })).toBeVisible();

        const sections = within(editor.getByRole('tablist', { name: 'Gluten editor sections' }));
        fireEvent.click(sections.getByRole('tab', { name: 'Sidechain' }));
        expect(editor.getByRole('slider', { name: 'SC HPF' })).toBeVisible();
        expect(editor.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuenow', '-27');
        fireEvent.click(editor.getByRole('button', { name: 'Presets' }));
        const list = within(screen.getByRole('dialog', { name: 'Gluten presets' }));
        fireEvent.change(list.getByLabelText('Search Gluten presets'), { target: { value: 'Gentle' } });
        expect(list.getByRole('button', { name: /Gentle Glue/ })).toBeVisible();
        expect(screen.getAllByRole('searchbox')).toHaveLength(1);
        expect(peer.getByRole('button', { name: 'Presets' })).toHaveAttribute('aria-expanded', 'false');
        expect(peer.getByRole('tab', { name: 'Dynamics' })).toHaveAttribute('aria-selected', 'true');
        expect(peer.queryByLabelText('Search Gluten presets')).toBeNull();
        expect(peer.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuenow', '-43');
        expect(captureDurableDocumentWitness()).toBe(witness);
        expect(rawTrack()).toEqual(before);
        expect(glutenStore.value).toEqual(session);
        expect(undoHistoryStore.value).toEqual(history);
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    it('rehydrates a mounted legacy device without adding metadata when its session is reset', () => {
        const project = structuredClone(trackStore.value!);
        const parameters = structuredClone(project.tracks[0]!.devices[0]!.parameterValues);
        expect(project.tracks[0]!.devices[0]!.deviceState).toBeUndefined();
        render(<GlutenPanel deviceId="a" />);
        openSection('Advanced');

        act(() => {
            glutenStore.set({});
            projectCrdtToStores({ resetProjections: true });
        });

        expect(screen.getByRole('tab', { name: 'Advanced' })).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('slider', { name: 'Attack' })).toBeVisible();
        expect(screen.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuenow', '-27');
        expect(screen.getByRole('slider', { name: 'Makeup' })).toHaveAttribute('aria-valuenow', '5');
        expect(glutenStore.value?.a?.uiLevel).toBe(1);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(parameters);
        expect(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toBeUndefined();
    });

    it('restores distinct saved tiers after session loss and admits the same controls', async () => {
        const before = structuredClone(rawTrack().devices.map((device) => device.parameterValues));
        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'a', state: { version: 1, data: { disclosureTier: 'lab' } } },
            });
            await executeUserAppAction({
                type: 'setDeviceState',
                payload: { deviceId: 'b', state: { version: 1, data: { disclosureTier: 'shape' } } },
            });
        });
        expect(rawTrack().devices.map((device) => device.deviceState)).toEqual([
            { version: 1, data: { disclosureTier: 'lab' } },
            { version: 1, data: { disclosureTier: 'shape' } },
        ]);
        act(() => glutenStore.set({}));
        for (const [deviceId, level, threshold] of [
            ['a', 5, '-27'],
            ['b', 2, '-43'],
        ] as const) {
            const panel = render(<GlutenPanel deviceId={deviceId} />);
            expect(glutenStore.value?.[deviceId]?.uiLevel).toBe(level);
            expect(screen.getByRole('slider', { name: 'Attack' })).toBeVisible();
            expect(screen.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuenow', threshold);
            openSection('Advanced');
            expect(screen.getByRole('button', { name: '4×' })).toBeVisible();
            openSection('Sidechain');
            expect(screen.getByRole('slider', { name: 'SC HPF' })).toBeVisible();
            panel.unmount();
        }
        expect(rawTrack().devices.map((device) => device.parameterValues)).toEqual(before);
    });
});
