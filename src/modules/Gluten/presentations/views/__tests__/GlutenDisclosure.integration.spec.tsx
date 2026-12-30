import { getObjectId } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

function expectPatchName(name: string): void {
    expect(screen.getByLabelText('Current preset')).toHaveTextContent(name);
}

function openSection(name: string): void {
    const sections = within(screen.getByRole('group', { name: 'Gluten editor sections' }));
    const choice = sections.getByRole('button', { name });
    fireEvent.click(choice);
    expect(choice).toHaveAttribute('aria-pressed', 'true');
}

const SECTION_CONTROLS = [
    {
        name: 'Dynamics',
        sliders: ['Amount', 'Range', 'Stage 2'],
        buttons: ['Auto rel', 'Auto gain', 'VCA', 'Opto', 'FET', 'Diode'],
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
        buttons: ['1×', '2×', '4×', 'Delta', 'Match', 'Feedback', 'Feed forward'],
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
        openSection('Presets');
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

    it('commits an equal explicit Bus Glue pick as a preset name edit and undoes it to Init', async () => {
        const project = trackStore.value!;
        const track = project.tracks[0]!;
        const devices = [{ ...track.devices[0]!, parameterValues: INIT_PARAMETERS }, ...track.devices.slice(1)];
        trackStore.set({ ...project, tracks: [{ ...track, devices }] });
        flushAutomergeStorageWrites();
        const before = structuredClone(rawTrack());
        render(<GlutenPanel deviceId="a" />);
        expectPatchName('Init');
        openSection('Presets');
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
        openSection('Presets');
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

    it('makes all control groups reachable while retaining the primary controls and values', () => {
        render(<GlutenPanel deviceId="a" />);
        const primary = within(screen.getByRole('region', { name: 'Compressor controls' }));
        for (const name of ['VCA', 'Opto', 'FET', 'Diode', 'Glue', 'Punch', 'Smooth', 'Pump']) {
            expect(primary.getByRole('button', { name })).toBeVisible();
        }
        const threshold = primary.getByRole('slider', { name: 'Threshold' });

        for (const { name, sliders, buttons } of SECTION_CONTROLS) {
            openSection(name);
            const task = within(screen.getByRole('region', { name }));
            for (const slider of sliders) {
                expect(task.getByRole('slider', { name: slider })).toBeVisible();
            }
            for (const button of buttons) {
                expect(task.getByRole('button', { name: button })).toBeVisible();
            }
            for (const label of ['Ratio', 'Attack', 'Release', 'Knee', 'Makeup', 'Mix']) {
                expect(primary.getByRole('slider', { name: label })).toBeVisible();
            }
            expect(primary.getByRole('slider', { name: 'Threshold' })).toBe(threshold);
            expect(threshold).toHaveAttribute('aria-valuenow', '-27');
            expect(screen.getByRole('meter', { name: 'Init gain reduction meter' })).toBeVisible();
            expectPatchName('Init');
        }

        openSection('Presets');
        expect(screen.getByRole('searchbox', { name: 'Search Gluten presets' })).toBeVisible();
        expect(screen.getByRole('button', { name: /Bus Glue/ })).toBeVisible();
        expect(primary.getByRole('slider', { name: 'Threshold' })).toBe(threshold);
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

        const sections = within(editor.getByRole('group', { name: 'Gluten editor sections' }));
        fireEvent.click(sections.getByRole('button', { name: 'Sidechain' }));
        expect(editor.getByRole('slider', { name: 'SC HPF' })).toBeVisible();
        expect(editor.getByRole('slider', { name: 'Threshold' })).toHaveAttribute('aria-valuenow', '-27');
        fireEvent.click(sections.getByRole('button', { name: 'Presets' }));
        fireEvent.change(editor.getByLabelText('Search Gluten presets'), { target: { value: 'Gentle' } });
        expect(editor.getByRole('button', { name: /Gentle Glue/ })).toBeVisible();
        expect(peer.getByRole('button', { name: 'Dynamics' })).toHaveAttribute('aria-pressed', 'true');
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

        expect(screen.getByRole('button', { name: 'Advanced' })).toHaveAttribute('aria-pressed', 'true');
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
