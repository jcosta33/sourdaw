import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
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

import { crustMeterStore, crustStore, getCrustState } from '../../../stores/crustStore';
import { encodeCrustPresetParameters } from '../../../useCases/crustParamBridge/encodeCrustPresetParameters';
import { getCrustFactoryPreset } from '../../../useCases/crustPresets';
import { selectCrustFactoryPreset } from '../../../useCases/selectCrustFactoryPreset';
import { CrustPanel } from '../CrustPanel';

const updateDeviceParameters = vi.hoisted(() =>
    vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParameters>()
);
const updateDeviceParam = vi.hoisted(() => vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParam>());
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParameters,
    updateDeviceParam,
}));

const PROJECT = 'crust-preset-metadata-reload';
type Root = { tracks: { tracks: Track[] } };
let notifications: NotifyPayload[];

function rawTrack(): Track {
    const track = getCrdtDoc<Root>('root')?.tracks.tracks[0];
    if (!track) {
        throw new Error('Expected the Crust track');
    }
    return track;
}

function getDevice(deviceId: string) {
    const device = rawTrack().devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error(`Expected device ${deviceId}`);
    }
    return device;
}

function shownPreset(): HTMLElement {
    return screen.getByRole('group', { name: 'Preset' });
}

function targetTrigger(): HTMLElement {
    return screen.getByRole('button', { name: /^Loudness target:/ });
}

function openPresetMenu(): void {
    fireEvent.keyDown(screen.getByRole('button', { name: 'Presets' }), { key: 'Enter' });
    expect(screen.getByRole('menu', { name: 'Presets' })).toBeVisible();
}

function openTargetMenu(): void {
    fireEvent.keyDown(targetTrigger(), { key: 'Enter' });
    expect(screen.getByRole('menu', { name: /^Loudness target:/ })).toBeVisible();
}

function simulateReload(deviceId = 'a'): void {
    const persisted = structuredClone(rawTrack());
    cleanup();
    crustStore.set({});
    crustMeterStore.set({});
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({ tracks: [persisted] }).tracks,
    });
    render(<CrustPanel deviceId={deviceId} />);
}

async function seedTrack(tracks: readonly unknown[]): Promise<void> {
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({ tracks }).tracks,
    });
    flushAutomergeStorageWrites();
}

describe('Crust preset name and loudness target persistence across reload', () => {
    beforeEach(async () => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        updateDeviceParameters.mockReset();
        updateDeviceParam.mockReset();
        clearUndoHistory();
        sessionStorage.removeItem('sourdaw-undo-session');
        configureAutomergeStoragePort(null);
        notifications = [];
        const events = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        events.on('ui.notify', (payload) => {
            notifications.push(payload);
        });
        setNotificationEventBus(events);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        resetCrdtProjectAuthority(PROJECT);
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        reconcileSessionUndoForProject({ projectId: PROJECT, captureWitness: captureDurableDocumentWitness });
        crustStore.set({});
        crustMeterStore.set({});
        await seedTrack([
            {
                id: 'track',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: {
                            gain: 1,
                            ceiling: -0.5,
                        },
                        deviceState: { version: 1, data: { disclosureTier: 'shape', sentinel: 'keep' } },
                    },
                    {
                        id: 'b',
                        name: 'Crust B',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: {
                            gain: 4,
                            ceiling: -1.0,
                        },
                        deviceState: { version: 1, data: { disclosureTier: 'play' } },
                    },
                ],
            },
        ]);
    });

    afterEach(() => {
        cleanup();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        crustStore.set({});
        crustMeterStore.set({});
        clearUndoHistory();
        sessionStorage.removeItem('sourdaw-undo-session');
    });

    it('restores Loud Club preset name and parameters after save/reload and remount', async () => {
        render(<CrustPanel deviceId="a" />);
        openPresetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Loud Club/ }));

        await waitFor(() => {
            expect(shownPreset()).toHaveTextContent('Loud Club');
        });
        expect(getDevice('a').deviceState).toMatchObject({
            version: 1,
            data: {
                disclosureTier: 'shape',
                sentinel: 'keep',
                presetName: 'Loud Club',
                streamingPreset: 'spotify',
            },
        });

        simulateReload('a');

        expect(shownPreset()).toHaveTextContent('Loud Club');
        expect(getCrustState('a').patch).toMatchObject({
            name: 'Loud Club',
            algorithm: 'aggressive',
            gain: 6,
            oversampling: 4,
            satEnabled: true,
            satAlgorithm: 'tape',
        });
    });

    it('restores Broadcast EBU R128 preset name and loudness target after save/reload and remount', async () => {
        render(<CrustPanel deviceId="a" />);
        openPresetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Broadcast EBU R128/ }));

        await waitFor(() => {
            expect(shownPreset()).toHaveTextContent('Broadcast EBU R128');
            expect(targetTrigger()).toHaveTextContent('EBU R128');
            expect(targetTrigger()).toHaveAccessibleName('Loudness target: EBU R128, -23 LUFS');
        });

        simulateReload('a');

        expect(shownPreset()).toHaveTextContent('Broadcast EBU R128');
        expect(targetTrigger()).toHaveTextContent('EBU R128');
        expect(targetTrigger()).toHaveAccessibleName('Loudness target: EBU R128, -23 LUFS');
        expect(getCrustState('a').patch).toMatchObject({
            name: 'Broadcast EBU R128',
            streamingPreset: 'ebu_r128',
            algorithm: 'wall',
            oversampling: 16,
            gain: 0,
            ceiling: -1,
        });
    });

    it('persists manual Amazon Music and Custom target selections across reload', async () => {
        render(<CrustPanel deviceId="a" />);
        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));

        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.streamingPreset).toBe('amazon');
            expect(targetTrigger()).toHaveTextContent('Amazon Music');
            expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toHaveValue(-2);
        });

        simulateReload('a');

        expect(targetTrigger()).toHaveTextContent('Amazon Music');
        expect(targetTrigger()).toHaveAccessibleName('Loudness target: Amazon Music, -14 LUFS');
        expect(getCrustState('a').patch).toMatchObject({
            streamingPreset: 'amazon',
            ceiling: -2,
        });

        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Custom/ }));

        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.streamingPreset).toBe('custom');
            expect(targetTrigger()).toHaveTextContent('Custom');
        });

        simulateReload('a');

        expect(targetTrigger()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch).toMatchObject({
            streamingPreset: 'custom',
            ceiling: -2,
        });
    });

    it('undoes and redoes factory preset metadata while preserving later disclosure edits and sparse footprint', async () => {
        render(<CrustPanel deviceId="a" />);
        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));

        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.streamingPreset).toBe('amazon');
            expect(getDevice('a').parameterValues.ceiling).toBe(-2);
        });
        expect(Object.hasOwn(getDevice('a').parameterValues, 'attackAuto')).toBe(false);

        openPresetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Broadcast EBU R128/ }));
        await waitFor(() => {
            expect(shownPreset()).toHaveTextContent('Broadcast EBU R128');
            expect(getDevice('a').deviceState?.data.streamingPreset).toBe('ebu_r128');
        });

        await act(async () => {
            await executeUserAppAction({
                type: 'setDeviceState',
                payload: {
                    deviceId: 'a',
                    state: { version: 1, data: { ...getDevice('a').deviceState?.data, disclosureTier: 'build' } },
                },
            });
        });
        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.disclosureTier).toBe('build');
            expect(getCrustState('a').patch.uiLevel).toBe(3);
        });

        await act(() => undo());
        expect(getDevice('a').parameterValues.ceiling).toBe(-2);
        expect(Object.hasOwn(getDevice('a').parameterValues, 'attackAuto')).toBe(false);
        expect(getDevice('a').deviceState?.data.streamingPreset).toBe('amazon');
        expect(getDevice('a').deviceState?.data.presetName).toBeUndefined();
        expect(getDevice('a').deviceState?.data.disclosureTier).toBe('build');
        expect(getCrustState('a').patch).toMatchObject({
            name: 'Init',
            streamingPreset: 'amazon',
            uiLevel: 3,
        });

        await act(() => redo());
        expect(getDevice('a').deviceState?.data).toMatchObject({
            presetName: 'Broadcast EBU R128',
            streamingPreset: 'ebu_r128',
            disclosureTier: 'build',
        });
        expect(getCrustState('a').patch).toMatchObject({
            name: 'Broadcast EBU R128',
            streamingPreset: 'ebu_r128',
            uiLevel: 3,
        });
    });

    it('restores undefined deviceState on undo when loading a preset onto a device without deviceState', async () => {
        await seedTrack([
            {
                id: 'track',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: { gain: 1 },
                    },
                ],
            },
        ]);
        render(<CrustPanel deviceId="a" />);
        expect(getDevice('a').deviceState).toBeUndefined();

        openPresetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Loud Club/ }));
        await waitFor(() => {
            expect(shownPreset()).toHaveTextContent('Loud Club');
            expect(getDevice('a').deviceState).toEqual({
                version: 1,
                data: { presetName: 'Loud Club', streamingPreset: 'spotify' },
            });
        });

        await act(() => undo());
        expect(Object.hasOwn(getDevice('a'), 'deviceState')).toBe(false);
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch.name).toBe('Init');
        expect(targetTrigger()).toHaveTextContent('Spotify / Apple Music');
    });

    it('repairs drifted preset metadata when all 27 numeric values already match the factory preset', async () => {
        const ebu = getCrustFactoryPreset('broadcast-ebu');
        if (!ebu) {
            throw new Error('Expected broadcast-ebu preset');
        }
        const ebuParams = encodeCrustPresetParameters(ebu.patch);
        await seedTrack([
            {
                id: 'track',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: ebuParams,
                        deviceState: { version: 1, data: { disclosureTier: 'shape', streamingPreset: 'youtube' } },
                    },
                ],
            },
        ]);
        render(<CrustPanel deviceId="a" />);
        expect(targetTrigger()).toHaveTextContent('YouTube');
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch.name).toBe('Init');

        openPresetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Broadcast EBU R128/ }));
        await waitFor(() => {
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            expect(getDevice('a').deviceState).toEqual({
                version: 1,
                data: {
                    disclosureTier: 'shape',
                    presetName: 'Broadcast EBU R128',
                    streamingPreset: 'ebu_r128',
                },
            });
        });

        await act(() => undo());
        expect(getDevice('a').deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', streamingPreset: 'youtube' },
        });
        expect(targetTrigger()).toHaveTextContent('YouTube');
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch.name).toBe('Init');

        await act(() => redo());
        expect(getDevice('a').deviceState).toEqual({
            version: 1,
            data: {
                disclosureTier: 'shape',
                presetName: 'Broadcast EBU R128',
                streamingPreset: 'ebu_r128',
            },
        });
        expect(targetTrigger()).toHaveTextContent('EBU R128');
        expect(shownPreset()).toHaveTextContent('Broadcast EBU R128');
    });

    it('falls back safely and refuses edits when deviceState version is unsupported (99)', async () => {
        const futureState = {
            version: 99,
            data: { presetName: 'Future Preset', streamingPreset: 'ebu_r128', sentinel: 'keep' },
        };
        await seedTrack([
            {
                id: 'track',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: { gain: 1 },
                        deviceState: futureState,
                    },
                ],
            },
        ]);
        render(<CrustPanel deviceId="a" />);

        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch.name).toBe('Init');
        expect(targetTrigger()).toHaveTextContent('Spotify / Apple Music');

        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));
        await waitFor(() => {
            expect(notifications).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        level: 'warning',
                        message: 'This Crust loudness target was saved by a newer version and cannot be changed here.',
                    }),
                ])
            );
        });
        expect(getDevice('a').deviceState).toEqual(futureState);
        expect(getDevice('a').parameterValues.ceiling).toBeUndefined();

        notifications = [];
        await act(() => selectCrustFactoryPreset('a', 'loud-club'));
        expect(notifications).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    level: 'warning',
                    message: 'This Crust preset state was saved by a newer version and cannot be changed here.',
                }),
            ])
        );
        expect(getDevice('a').deviceState).toEqual(futureState);
    });

    it('ignores blank presetName and invalid streamingPreset metadata values on reload', async () => {
        await seedTrack([
            {
                id: 'track',
                name: 'Master',
                kind: 'audio',
                devices: [
                    {
                        id: 'a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: { gain: 1 },
                        deviceState: {
                            version: 1,
                            data: { presetName: '   ', streamingPreset: 'bogus', disclosureTier: 'shape' },
                        },
                    },
                ],
            },
        ]);
        render(<CrustPanel deviceId="a" />);

        expect(shownPreset()).toHaveTextContent('Custom');
        expect(targetTrigger()).toHaveTextContent('Spotify / Apple Music');
        expect(getCrustState('a').patch).toMatchObject({
            name: 'Init',
            streamingPreset: 'spotify',
            uiLevel: 2,
        });
    });

    it('keeps two Crust instances isolated across preset/target edits and reload', async () => {
        const viewA = render(<CrustPanel deviceId="a" />);
        openPresetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Loud Club/ }));
        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.presetName).toBe('Loud Club');
        });
        viewA.unmount();

        const viewB = render(<CrustPanel deviceId="b" />);
        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));
        await waitFor(() => {
            expect(getDevice('b').deviceState?.data.streamingPreset).toBe('amazon');
        });
        viewB.unmount();

        simulateReload('a');
        expect(shownPreset()).toHaveTextContent('Loud Club');
        expect(targetTrigger()).toHaveTextContent('Spotify / Apple Music');
        cleanup();

        simulateReload('b');
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('b').patch.name).toBe('Init');
        expect(targetTrigger()).toHaveTextContent('Amazon Music');
    });

    it('refuses Target edits on a frozen track and leaves both deviceState and ceiling unchanged', async () => {
        await seedTrack([
            {
                id: 'track',
                name: 'Master',
                kind: 'audio',
                frozen: true,
                devices: [
                    {
                        id: 'a',
                        name: 'Crust A',
                        type: 'crust',
                        bypassed: false,
                        parameterValues: { gain: 1, ceiling: -0.5 },
                        deviceState: { version: 1, data: { disclosureTier: 'shape', streamingPreset: 'spotify' } },
                    },
                ],
            },
        ]);
        const beforeState = structuredClone(getDevice('a').deviceState);
        render(<CrustPanel deviceId="a" />);

        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));

        await waitFor(() => {
            expect(notifications).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        level: 'warning',
                        message: 'Could not change the loudness target. The Crust device is no longer editable.',
                    }),
                ])
            );
        });
        expect(getDevice('a').deviceState).toEqual(beforeState);
        expect(getDevice('a').parameterValues.ceiling).toBe(-0.5);
    });

    it('serializes rapid Target selections so the latest pick wins without a conflict warning', async () => {
        render(<CrustPanel deviceId="a" />);

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const blocker = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;

        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));
        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /YouTube/ }));

        release.resolve();
        await blocker;

        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.streamingPreset).toBe('youtube');
            expect(getDevice('a').parameterValues.ceiling).toBe(-1);
            expect(targetTrigger()).toHaveTextContent('YouTube');
        });
        expect(notifications).toEqual([]);
    });

    it('does not apply device a ceiling when CrustPanel rerenders to device b while target write is queued', async () => {
        const view = render(<CrustPanel deviceId="a" />);

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const blocker = transactSnapshot(async () => {
            entered.resolve();
            await release.promise;
        });
        await entered.promise;

        openTargetMenu();
        fireEvent.click(screen.getByRole('menuitemradio', { name: /Amazon Music/ }));

        view.rerender(<CrustPanel deviceId="b" />);

        release.resolve();
        await blocker;

        await waitFor(() => {
            expect(getDevice('a').deviceState?.data.streamingPreset).toBe('amazon');
        });
        expect(getDevice('b').parameterValues.ceiling).toBe(-1);
        expect(getDevice('b').deviceState?.data.streamingPreset).toBeUndefined();
    });
});
