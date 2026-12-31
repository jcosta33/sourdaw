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
import * as commandApi from '#/modules/Command/useCases';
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
    mutateCrdtDoc,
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

import { crustMeterStore, crustStore, getCrustState, setCrustParam } from '../../../stores/crustStore';
import { selectCrustFactoryPreset } from '../../../useCases/selectCrustFactoryPreset';
import { setCrustStreamingPreset } from '../../../useCases/setCrustStreamingPreset';
import { CrustPanel } from '../CrustPanel';

const updateDeviceParameters = vi.hoisted(() =>
    vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParameters>()
);
const updateDeviceParam = vi.hoisted(() => vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParam>());
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 48_000,
    updateDeviceParameters,
    updateDeviceParam,
    // The Routing pictures are computed at the session's rate, and no engine is composed here.
    getAudioSampleRate: () => 48_000,
}));

// Style must precede algorithm because the engine derives an algorithm from style.
const PUNCHY = {
    gain: 2,
    ceiling: -0.3,
    style: 0,
    algorithm: 1,
    lookahead: 2,
    attack: 0,
    release: 0,
    attackAuto: 1,
    releaseAuto: 1,
    channelLinkTransient: 80,
    channelLinkRelease: 100,
    truePeak: 1,
    oversampling: 4,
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
const BEFORE_RUNTIME = {
    ...PUNCHY,
    gain: 7,
    ceiling: -1.5,
    style: 2,
    algorithm: 4,
    channelLinkTransient: 100,
    truePeak: 0,
    satAlgorithm: 3,
};
const PROJECT = 'crust-factory-preset-view';
let notifications: NotifyPayload[];
type Root = { tracks: { tracks: Track[] } };
function rawTrack(): Track {
    const track = getCrdtDoc<Root>('root')?.tracks.tracks[0];
    if (!track) {
        throw new Error('Expected the Crust track');
    }
    return track;
}
function expectEngine(values: Record<string, number>): void {
    expect(updateDeviceParameters).toHaveBeenCalledExactlyOnceWith('track', 'a', Object.entries(values));
    updateDeviceParameters.mockClear();
}
function openPreset(): HTMLElement {
    const trigger = screen.getByRole('button', { name: 'Presets' });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Crust presets' })).toBeVisible();
    return trigger;
}
function presetRow(name: string): HTMLElement {
    return within(screen.getByRole('dialog', { name: 'Crust presets' })).getByRole('button', { name });
}
async function closePreset(trigger: HTMLElement): Promise<void> {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole('dialog', { name: 'Crust presets' })).not.toBeInTheDocument();
}
function shownPreset(): HTMLElement {
    return screen.getByRole('group', { name: 'Preset' });
}
async function queueSelection(change: (transaction: object) => void): Promise<void> {
    const entered = Promise.withResolvers<object>();
    const release = Promise.withResolvers<void>();
    const snapshot = transactSnapshot(async (transaction) => {
        entered.resolve(transaction);
        await release.promise;
    });
    const transaction = await entered.promise;
    const selection = selectCrustFactoryPreset('a', 'punchy-bus');
    try {
        change(transaction);
    } finally {
        release.resolve();
    }
    await snapshot;
    trackStore.hydrate();
    await selection;
}

describe('Crust factory preset history on the mounted panel', () => {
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
        trackStore.set({
            ...defaultTrackState,
            tracks: sanitizeTrackSnapshot({
                tracks: [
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
                                    gain: 7,
                                    ceiling: -1.5,
                                    style: 2,
                                    algorithm: 4,
                                    truePeak: 0,
                                    satAlgorithm: 3,
                                },
                                deviceState: { version: 1, data: { disclosureTier: 'shape', sentinel: 'keep' } },
                            },
                            { id: 'b', name: 'Crust B', type: 'crust', bypassed: false, parameterValues: { gain: 9 } },
                        ],
                    },
                ],
            }).tracks,
        });
        flushAutomergeStorageWrites();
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
    it('loads Punchy Bus as one replayable edit while retaining focus, open view, and sparse project state', async () => {
        render(<CrustPanel deviceId="a" />);
        await act(() => executeUserAppAction({ type: 'renameTrack', payload: { trackId: 'track', name: 'Drums' } }));
        const before = structuredClone(rawTrack());
        expect(before.devices[0]!.parameterValues).not.toHaveProperty('attackAuto');
        const ceiling = screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' });
        expect(ceiling).toHaveValue(-1.5);
        // The saved name is still Init, but these settings are no longer what Init stands for.
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch.name).toBe('Init');
        const trigger = openPreset();
        const option = presetRow('Punchy Bus');
        act(() => option.focus());
        expect(option).toHaveFocus();
        await closePreset(trigger);
        openPreset();
        fireEvent.click(presetRow('Punchy Bus'));
        await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(2));
        expect(presetRow('Punchy Bus')).toHaveAttribute('aria-pressed', 'true');
        await closePreset(trigger);
        const after = structuredClone(rawTrack());
        expect(ceiling).toHaveValue(-0.3);
        expect(shownPreset()).toHaveTextContent('Punchy Bus');
        expect(after.devices[0]!.parameterValues).toEqual(PUNCHY);
        expect(after.devices[0]!.deviceState).toEqual({
            version: 1,
            data: {
                disclosureTier: 'shape',
                sentinel: 'keep',
                presetName: 'Punchy Bus',
                streamingPreset: 'spotify',
            },
        });
        expect(after.devices[1]).toEqual(before.devices[1]);
        expect(trackStore.value?.tracks[0]).toEqual(after);
        expect(undoHistoryStore.value?.past).toMatchObject([
            { action: { type: 'renameTrack' } },
            {
                label: 'Load Punchy Bus',
                action: { type: 'setCrustFactoryPreset', payload: { presetId: 'punchy-bus' } },
            },
        ]);
        expectEngine(PUNCHY);
        await act(() => undo());
        expect(rawTrack()).toEqual(before);
        expect(trackStore.value?.tracks[0]).toEqual(before);
        expect(ceiling).toHaveValue(-1.5);
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(getCrustState('a').patch.name).toBe('Init');
        expect(trigger).toHaveFocus();
        expect(Object.hasOwn(rawTrack().devices[0]!.parameterValues, 'attackAuto')).toBe(false);
        expect(Object.hasOwn(trackStore.value!.tracks[0]!.devices[0]!.parameterValues, 'attackAuto')).toBe(false);
        expectEngine(BEFORE_RUNTIME);
        const routing = screen.getByRole('tab', { name: 'Routing' });
        fireEvent.click(routing);
        await act(() => redo());
        expect(rawTrack()).toEqual(after);
        expect(trackStore.value?.tracks[0]).toEqual(after);
        expect(shownPreset()).toHaveTextContent('Punchy Bus');
        expect(routing).toHaveAttribute('aria-selected', 'true');
        fireEvent.click(screen.getByRole('tab', { name: 'Limiter' }));
        expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toHaveValue(-0.3);
        expectEngine(PUNCHY);
        await act(() => undo());
        await act(() => undo());
        expect(rawTrack().name).toBe('Master');
    });
    it('steps from the title row to the next listed preset as one undoable edit', async () => {
        render(<CrustPanel deviceId="a" />);
        const before = structuredClone(rawTrack());
        const next = screen.getByRole('button', { name: 'Next preset' });
        act(() => next.focus());

        fireEvent.click(next);

        await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        // The saved name is unlisted, so a step forward enters at the top of the list.
        expect(shownPreset()).toHaveTextContent('Transparent Master');
        expect(undoHistoryStore.value?.past).toMatchObject([
            { action: { type: 'setCrustFactoryPreset', payload: { presetId: 'transparent-master' } } },
        ]);

        await act(() => undo());

        expect(rawTrack()).toEqual(before);
        expect(shownPreset()).toHaveTextContent('Custom');
        expect(next).toHaveFocus();
    });
    it('steps back from an unlisted name to the last listed preset', async () => {
        render(<CrustPanel deviceId="a" />);
        expect(getCrustState('a').patch.name).toBe('Init');

        fireEvent.click(screen.getByRole('button', { name: 'Previous preset' }));

        await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        expect(shownPreset()).toHaveTextContent('Warm Analog');
        expect(undoHistoryStore.value?.past).toMatchObject([
            { action: { type: 'setCrustFactoryPreset', payload: { presetId: 'warm-analog' } } },
        ]);
    });
    it('marks the loaded preset in the list, and no preset once the name reads Custom', async () => {
        render(<CrustPanel deviceId="a" />);
        const trigger = openPreset();
        fireEvent.click(presetRow('Punchy Bus'));
        await waitFor(() => expect(shownPreset()).toHaveTextContent('Punchy Bus'));
        await closePreset(trigger);

        openPreset();
        expect(presetRow('Punchy Bus')).toHaveAttribute('aria-pressed', 'true');
        await closePreset(trigger);
        act(() => setCrustParam('a', 'truePeak', false));
        expect(shownPreset()).toHaveTextContent('Custom');
        openPreset();

        expect(presetRow('Punchy Bus')).toHaveAttribute('aria-pressed', 'false');
        const rows = within(screen.getByRole('group', { name: 'Factory presets' }));
        expect(rows.queryByRole('button', { pressed: true })).not.toBeInTheDocument();
    });
    it('reasserts an already selected preset without another project write or history entry', async () => {
        await selectCrustFactoryPreset('a', 'punchy-bus');
        expect(rawTrack().devices[0]!.parameterValues).toEqual(PUNCHY);
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        expectEngine(PUNCHY);
        const before = structuredClone(rawTrack());
        const history = structuredClone(undoHistoryStore.value);
        const witness = captureDurableDocumentWitness();
        await selectCrustFactoryPreset('a', 'punchy-bus');
        expect(rawTrack()).toEqual(before);
        expect(captureDurableDocumentWitness()).toEqual(witness);
        expect(undoHistoryStore.value).toEqual(history);
        expectEngine(PUNCHY);
        expect(notifications).toEqual([]);
    });
    it.each([
        {
            reason: 'missing',
            deviceId: 'missing',
            prepare: (track: Track) => track,
            verify: (track: Track) => expect(track.devices.map((device) => device.id)).not.toContain('missing'),
        },
        {
            reason: 'frozen',
            deviceId: 'a',
            prepare: (track: Track) => {
                track.frozen = true;
            },
            verify: (track: Track) => expect(track.frozen).toBe(true),
        },
        {
            reason: 'wrong type',
            deviceId: 'a',
            prepare: (track: Track) => {
                track.devices[0]!.type = 'eq';
            },
            verify: (track: Track) => expect(track.devices[0]!.type).toBe('eq'),
        },
    ])(
        'refuses a $reason owner without changing project, history, or runtime',
        async ({ deviceId, prepare, verify }) => {
            await transactSnapshot((snapshotTransaction) => {
                mutateCrdtDoc<Root>({
                    id: 'root',
                    snapshotTransaction,
                    changeFn: (doc) => {
                        prepare(doc.tracks.tracks[0]!);
                    },
                });
                return Promise.resolve();
            });
            trackStore.hydrate();
            const before = structuredClone(rawTrack());
            verify(before);
            const history = structuredClone(undoHistoryStore.value);
            const witness = captureDurableDocumentWitness();
            await selectCrustFactoryPreset(deviceId, 'punchy-bus');
            expect(rawTrack()).toEqual(before);
            expect(captureDurableDocumentWitness()).toEqual(witness);
            expect(undoHistoryStore.value).toEqual(history);
            expect(updateDeviceParameters).not.toHaveBeenCalled();
            expect(notifications).toMatchObject([
                { level: 'warning', message: 'Could not load the preset. The Crust device is no longer editable.' },
            ]);
        }
    );
    it('retains the committed preset and history when the runtime update fails', async () => {
        const before = structuredClone(rawTrack());
        expect(before.devices[0]!.parameterValues).not.toEqual(PUNCHY);
        expect(undoHistoryStore.value?.past).toEqual([]);
        updateDeviceParameters.mockImplementation(() => {
            throw new Error('runtime unavailable');
        });
        await selectCrustFactoryPreset('a', 'punchy-bus');
        expect(rawTrack().devices[0]!.parameterValues).toEqual(PUNCHY);
        expect(rawTrack().devices[1]).toEqual(before.devices[1]);
        expect(trackStore.value?.tracks[0]).toEqual(rawTrack());
        expect(undoHistoryStore.value?.past).toMatchObject([{ action: { type: 'setCrustFactoryPreset' } }]);
        expect(updateDeviceParameters.mock.calls).toEqual([
            ['track', 'a', Object.entries(PUNCHY)],
            ['track', 'a', Object.entries(PUNCHY)],
        ]);
        expect(notifications).toMatchObject([
            { level: 'warning', message: 'Punchy Bus was saved, but Crust could not finish applying it.' },
        ]);
    });
    it('refuses a queued preset when a peer changes a captured parameter', async () => {
        const before = structuredClone(rawTrack());
        await queueSelection((transaction) =>
            mutateCrdtDoc<Root>({
                id: 'root',
                snapshotTransaction: transaction,
                changeFn: (doc) => {
                    doc.tracks.tracks[0]!.devices[0]!.parameterValues.gain = 11;
                },
            })
        );
        const expected = structuredClone(before);
        expected.devices[0]!.parameterValues.gain = 11;
        expect(rawTrack()).toEqual(expected);
        expect(trackStore.value?.tracks[0]).toEqual(expected);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(updateDeviceParameters).not.toHaveBeenCalled();
    });
    it('refuses a queued preset when its same-valued device is replaced', async () => {
        const original = rawTrack().devices[0]!;
        const originalId = getObjectId(original);
        const replacement = structuredClone(original);
        await queueSelection((transaction) =>
            mutateCrdtDoc<Root>({
                id: 'root',
                snapshotTransaction: transaction,
                changeFn: (doc) => {
                    doc.tracks.tracks[0]!.devices.splice(0, 1, replacement);
                },
            })
        );
        expect(rawTrack().devices[0]).toEqual(replacement);
        expect(getObjectId(rawTrack().devices[0]!)).not.toBe(originalId);
        expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(replacement);
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(updateDeviceParameters).not.toHaveBeenCalled();
    });
    it('keeps the preset history and runtime untouched when Undo addresses a same-valued replacement', async () => {
        await selectCrustFactoryPreset('a', 'punchy-bus');
        expectEngine(PUNCHY);
        const original = rawTrack().devices[0]!;
        const originalId = getObjectId(original);
        const replacement = structuredClone(original);
        const history = structuredClone(undoHistoryStore.value);
        expect(history?.past).toHaveLength(1);

        await transactSnapshot((snapshotTransaction) => {
            mutateCrdtDoc<Root>({
                id: 'root',
                snapshotTransaction,
                changeFn: (doc) => {
                    doc.tracks.tracks[0]!.devices.splice(0, 1, replacement);
                },
            });
            return Promise.resolve();
        });
        expect(getObjectId(rawTrack().devices[0]!)).not.toBe(originalId);
        expect((await undo()).headConsumed).toBe(false);
        expect(rawTrack().devices[0]).toEqual(replacement);
        expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(replacement);
        expect(undoHistoryStore.value).toEqual(history);
        expect(updateDeviceParameters).not.toHaveBeenCalled();
    });
    it('restores Target and ceiling together before undoing and redoing the factory preset', async () => {
        render(<CrustPanel deviceId="a" />);
        const before = structuredClone(rawTrack());
        openPreset();
        fireEvent.click(presetRow('Punchy Bus'));
        await waitFor(() => expect(undoHistoryStore.value?.past).toHaveLength(1));
        const factory = structuredClone(rawTrack());
        fireEvent.keyDown(screen.getByRole('button', { name: 'Loudness target: Spotify / Apple Music, -14 LUFS' }), {
            key: 'Enter',
        });
        await screen.findByRole('menu', { name: /^Loudness target:/ });
        fireEvent.click(screen.getByRole('menuitemradio', { name: /YouTube/ }));
        await waitFor(() => expect(screen.getByRole('spinbutton', { name: 'Output ceiling in dBTP' })).toHaveValue(-1));
        expect(undoHistoryStore.value?.past).toHaveLength(2);
        const selected = structuredClone(rawTrack());
        expect(selected.devices[0]!.deviceState?.data.streamingPreset).toBe('youtube');
        await act(() => undo());
        expect(rawTrack()).toEqual(factory);
        expect(screen.getByRole('button', { name: 'Loudness target: Spotify / Apple Music, -14 LUFS' })).toBeVisible();
        await act(() => undo());
        expect(rawTrack()).toEqual(before);
        expect(getCrustState('a').patch.name).toBe('Init');
        expect(shownPreset()).toHaveTextContent('Custom');
        await act(() => redo());
        expect(rawTrack()).toEqual(factory);
        await act(() => redo());
        expect(rawTrack()).toEqual(selected);
        expect(notifications).toEqual([]);
    });
    it('keeps a default-valued ceiling absent and makes Custom metadata reversible', async () => {
        await act(() => setCrustStreamingPreset('b', 'club_dance'));
        expect(rawTrack().devices[1]!.parameterValues).not.toHaveProperty('ceiling');
        expect(rawTrack().devices[1]!.deviceState?.data.streamingPreset).toBe('club_dance');
        await act(() => setCrustStreamingPreset('b', 'custom'));
        expect(rawTrack().devices[1]!.parameterValues).not.toHaveProperty('ceiling');
        await act(() => undo());
        expect(rawTrack().devices[1]!.deviceState?.data.streamingPreset).toBe('club_dance');
        await act(() => undo());
        expect(rawTrack().devices[1]).not.toHaveProperty('deviceState');
        expect(rawTrack().devices[1]!.parameterValues).toEqual({ gain: 9 });
        await act(() => redo());
        await act(() => redo());
        expect(rawTrack().devices[1]!.deviceState?.data.streamingPreset).toBe('custom');
        expect(rawTrack().devices[1]!.parameterValues).toEqual({ gain: 9 });
    });
    it.each(['ceiling', 'target', 'replacement'] as const)(
        'refuses Target Undo after a peer %s change',
        async (field) => {
            await setCrustStreamingPreset('a', 'youtube');
            const history = structuredClone(undoHistoryStore.value);
            const originalId = getObjectId(rawTrack().devices[0]!);
            const replacement = structuredClone(rawTrack().devices[0]!);
            await transactSnapshot((snapshotTransaction) => {
                mutateCrdtDoc<Root>({
                    id: 'root',
                    snapshotTransaction,
                    changeFn: (doc) => {
                        const track = doc.tracks.tracks[0]!;
                        if (field === 'replacement') {
                            track.devices.splice(0, 1, replacement);
                        } else if (field === 'ceiling') {
                            track.devices[0]!.parameterValues.ceiling = -2;
                        } else {
                            track.devices[0]!.deviceState!.data.streamingPreset = 'amazon';
                        }
                    },
                });
                return Promise.resolve();
            });
            trackStore.hydrate();
            const peer = structuredClone(rawTrack());
            expect(getObjectId(rawTrack().devices[0]!) !== originalId).toBe(field === 'replacement');
            expect((await undo()).headConsumed).toBe(false);
            expect(rawTrack()).toEqual(peer);
            expect(undoHistoryStore.value).toEqual(history);
        }
    );
    it('preserves unrelated peer metadata and parameters when undoing a Target selection', async () => {
        const before = structuredClone(rawTrack().devices[0]!);
        await setCrustStreamingPreset('a', 'youtube');
        await transactSnapshot((snapshotTransaction) => {
            mutateCrdtDoc<Root>({
                id: 'root',
                snapshotTransaction,
                changeFn: (doc) => {
                    const device = doc.tracks.tracks[0]!.devices[0]!;
                    device.parameterValues.gain = 12;
                    device.deviceState!.data.sentinel = 'peer';
                },
            });
            return Promise.resolve();
        });
        trackStore.hydrate();
        expect((await undo()).headConsumed).toBe(true);
        expect(rawTrack().devices[0]!.parameterValues).toEqual({ ...before.parameterValues, gain: 12 });
        expect(rawTrack().devices[0]!.deviceState).toEqual({
            version: 1,
            data: { disclosureTier: 'shape', sentinel: 'peer' },
        });
    });
    it('does not reinterpret an unknown stored v1 Target', async () => {
        await executeUserAppAction({
            type: 'setDeviceState',
            payload: {
                deviceId: 'a',
                state: { version: 1, data: { streamingPreset: 'future-target', sentinel: 'keep' } },
            },
        });
        const before = structuredClone(rawTrack());
        const history = structuredClone(undoHistoryStore.value);
        expect(await setCrustStreamingPreset('a', 'youtube')).toBe(false);
        expect(rawTrack()).toEqual(before);
        expect(undoHistoryStore.value).toEqual(history);
    });

    it.each(['replacement', 'project'] as const)(
        'retires rapid queued Target picks after a %s change',
        async (change) => {
            const originalId = getObjectId(rawTrack().devices[0]!);
            const replacement = structuredClone(rawTrack().devices[0]!);
            const entered = Promise.withResolvers<object>();
            const release = Promise.withResolvers<void>();
            const snapshot = transactSnapshot(async (transaction) => {
                entered.resolve(transaction);
                await release.promise;
            });
            const transaction = await entered.promise;
            const first = setCrustStreamingPreset('a', 'youtube');
            const second = setCrustStreamingPreset('a', 'amazon');
            const transitionResults: boolean[] = [];
            const expectedTransition = change === 'project' ? [true, true] : [];
            try {
                if (change === 'replacement') {
                    mutateCrdtDoc<Root>({
                        id: 'root',
                        snapshotTransaction: transaction,
                        changeFn: (doc) => {
                            const track = doc.tracks.tracks[0]!;
                            track.devices.splice(0, 1, replacement);
                        },
                    });
                } else {
                    const transition = runProjectLoadTransaction();
                    transitionResults.push(await transition.prepare(), transition.activate());
                }
            } finally {
                release.resolve();
                await snapshot;
                trackStore.hydrate();
            }
            expect(transitionResults).toEqual(expectedTransition);
            expect(getObjectId(rawTrack().devices[0]!) !== originalId).toBe(change === 'replacement');
            expect(rawTrack().devices[0]).toEqual(replacement);
            expect(await first).toBe(false);
            expect(await second).toBe(false);
            expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-1.5);
            expect(rawTrack().devices[0]!.deviceState?.data).not.toHaveProperty('streamingPreset');
            expect(undoHistoryStore.value?.past).toEqual([]);
        }
    );
    it('refuses a queued latest Target after a same-device peer write', async () => {
        const entered = Promise.withResolvers<object>();
        const release = Promise.withResolvers<void>();
        const snapshot = transactSnapshot(async (transaction) => {
            entered.resolve(transaction);
            await release.promise;
        });
        const snapshotTransaction = await entered.promise;
        const first = setCrustStreamingPreset('a', 'youtube');
        const second = setCrustStreamingPreset('a', 'amazon');
        try {
            mutateCrdtDoc<Root>({
                id: 'root',
                snapshotTransaction,
                changeFn: (doc) => {
                    const device = doc.tracks.tracks[0]!.devices[0]!;
                    device.parameterValues.ceiling = -0.1;
                    device.deviceState!.data.streamingPreset = 'cd_master';
                },
            });
        } finally {
            release.resolve();
            await snapshot;
            trackStore.hydrate();
        }
        expect(await first).toBe(false);
        expect(await second).toBe(false);
        expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-0.1);
        expect(rawTrack().devices[0]!.deviceState?.data.streamingPreset).toBe('cd_master');
        expect(undoHistoryStore.value?.past).toEqual([]);
        expect(notifications).toMatchObject([{ level: 'warning' }]);
    });
    it('retains a committed predecessor through a superseded middle Target pick', async () => {
        const execute = commandApi.executeUserAppAction;
        const queued: Promise<boolean>[] = [];
        const admission = vi.spyOn(commandApi, 'executeUserAppAction').mockImplementationOnce((action, options) =>
            execute(action, {
                ...options,
                shouldExecute: () => {
                    const accepted = options?.shouldExecute?.() ?? true;
                    queued.push(setCrustStreamingPreset('a', 'tidal'));
                    queued.push(setCrustStreamingPreset('a', 'amazon'));
                    return accepted;
                },
            })
        );
        try {
            const first = await setCrustStreamingPreset('a', 'youtube');
            const results = await Promise.all(queued);
            expect(first).toBe(false);
            expect(results).toEqual([false, true]);
            expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-2);
            expect(rawTrack().devices[0]!.deviceState?.data.streamingPreset).toBe('amazon');
            expect(undoHistoryStore.value?.past).toHaveLength(2);
            await undo();
            expect(rawTrack().devices[0]!.deviceState?.data.streamingPreset).toBe('youtube');
            expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-1);
            await undo();
            expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-1.5);
            expect(rawTrack().devices[0]!.deviceState?.data).not.toHaveProperty('streamingPreset');
        } finally {
            admission.mockRestore();
        }
    });
    it('keeps the latest valid rapid Target pick on its original device', async () => {
        const first = setCrustStreamingPreset('a', 'youtube');
        const second = setCrustStreamingPreset('a', 'amazon');
        await Promise.all([first, second]);
        expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-2);
        expect(rawTrack().devices[0]!.deviceState?.data.streamingPreset).toBe('amazon');
        expect(rawTrack().devices[1]!.parameterValues).toEqual({ gain: 9 });
        expect(undoHistoryStore.value?.past).toHaveLength(1);
        await undo();
        expect(rawTrack().devices[0]!.parameterValues.ceiling).toBe(-1.5);
        expect(rawTrack().devices[0]!.deviceState?.data).not.toHaveProperty('streamingPreset');
    });
});
