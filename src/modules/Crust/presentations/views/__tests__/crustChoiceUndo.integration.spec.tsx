import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import * as automergeStorage from '#/infra/store/storage/createAutomergeStorage';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, linkedDeviceParameterValues } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    executeUserAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRevision,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { algorithmOfStyle } from '../../../models/CrustStyle';
import { crustStore, getCrustState } from '../../../stores/crustStore';
import { encodeCrustValue } from '../../../useCases/crustParamBridge/helpers';
import { setCrustParamWithAudio } from '../../../useCases/crustParamBridge/setCrustParamWithAudio';
import { CrustPanel } from '../CrustPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const audio = vi.hoisted(() => ({
    updateDeviceParam: vi.fn<typeof import('#/modules/AudioEngine/useCases').updateDeviceParam>(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioSampleRate: () => 48_000,
    updateDeviceParam: audio.updateDeviceParam,
}));

const TRACK = 'crust-track';
const DEVICE = 'crust-device';
const BASE_VALUES = { gain: 0, ceiling: -0.3 };
/** The algorithm the engine takes from each style index. */
const ENGINE_ALGORITHM_OF_STYLE = [0, 1, 7];

let notices: NotifyPayload[] = [];

function rawDevice(deviceId = DEVICE) {
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const device = root?.tracks.tracks
        .find((track) => track.id === TRACK)
        ?.devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error('Crust device is missing from raw authority');
    }
    return device;
}

function savedValues(deviceId = DEVICE): Record<string, number> {
    return structuredClone(rawDevice(deviceId).parameterValues);
}

function historyLength(): number {
    return captureUndoHistory().past.length;
}

function enginePlays(paramId: string): number | undefined {
    return audio.updateDeviceParam.mock.calls.findLast(([, , sent]) => sent === paramId)?.[3];
}

/** A style write moves the engine's algorithm as much as an algorithm write does. */
function engineAlgorithm(): number | undefined {
    let algorithm: number | undefined;
    for (const [, , paramId, value] of audio.updateDeviceParam.mock.calls) {
        if (paramId === 'style') {
            algorithm = ENGINE_ALGORITHM_OF_STYLE[value];
        }
        if (paramId === 'algorithm') {
            algorithm = value;
        }
    }
    return algorithm;
}

function openPanel(parameterValues: Record<string, number>): void {
    trackStore.set({
        tracks: [
            {
                ...createTrack({ id: TRACK, name: 'Crust', kind: 'audio' }),
                color: '#123456',
                devices: [{ id: DEVICE, type: 'crust', name: 'Crust', bypassed: false, parameterValues }],
            },
        ],
        selectedTrackId: TRACK,
        ghostClips: [],
    });
    crustStore.set({});
    flushAutomergeStorageWrites();
    render(<CrustPanel deviceId={DEVICE} />);
    audio.updateDeviceParam.mockClear();
}

function selectView(name: 'Limiter' | 'Routing'): void {
    fireEvent.click(screen.getByRole('tab', { name }));
}

function choice(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

async function click(element: HTMLElement): Promise<void> {
    await act(async () => {
        fireEvent.click(element);
        await Promise.resolve();
    });
}

async function expectHistoryLength(length: number): Promise<void> {
    await waitFor(() => expect(historyLength()).toBe(length));
}

async function choose<Key extends keyof CrustPatch>(key: Key, value: CrustPatch[Key]): Promise<void> {
    await act(async () => {
        setCrustParamWithAudio(DEVICE, key, value);
        await Promise.resolve();
    });
}

describe('Crust switches and choices through real Command and CRDT', () => {
    beforeEach(async () => {
        notices = [];
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        bus.on('ui.notify', (notice) => {
            notices.push(notice);
        });
        setNotificationEventBus(bus);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Crust choice integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
        audio.updateDeviceParam.mockReset();
    });

    afterEach(() => {
        cleanup();
        agentProjectRepairStateStore.set(null);
        registerCrdtStorageRuntime();
        flushAutomergeStorageWrites();
        clearHandlerRegistry();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
    });

    it.each<{ record: string; saved: Record<string, number>; before: boolean; after: boolean }>([
        { record: 'no saved value', saved: {}, before: true, after: false },
        { record: 'a saved value', saved: { truePeak: 0 }, before: false, after: true },
    ])('undoes and redoes True peak alone over $record', async ({ saved, before, after }) => {
        openPanel({ ...BASE_VALUES, ...saved });
        await act(() =>
            executeUserAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: DEVICE, paramId: 'gain', value: 6, expectedDeviceType: 'crust' },
            })
        );
        const recordBefore = savedValues();
        const truePeak = screen.getByRole('button', { name: 'True peak' });
        expect(truePeak).toHaveAttribute('aria-pressed', String(before));

        await click(truePeak);
        await expectHistoryLength(2);
        expect(savedValues()).toEqual({ ...recordBefore, truePeak: Number(after) });
        expect(enginePlays('truePeak')).toBe(Number(after));
        expect(truePeak).toHaveAttribute('aria-pressed', String(after));

        await act(() => undo());
        expect(savedValues()).toEqual(recordBefore);
        expect(savedValues().gain).toBe(6);
        expect(enginePlays('truePeak')).toBe(Number(before));
        expect(getCrustState(DEVICE).patch.truePeak).toBe(before);
        expect(truePeak).toHaveAttribute('aria-pressed', String(before));

        await act(() => redo());
        expect(savedValues()).toEqual({ ...recordBefore, truePeak: Number(after) });
        expect(enginePlays('truePeak')).toBe(Number(after));
        expect(truePeak).toHaveAttribute('aria-pressed', String(after));
    });

    it.each<{
        record: string;
        saved: Record<string, number>;
        before: CrustPatch['dither'];
        beforeLabel: string;
        engineBefore: number;
    }>([
        { record: 'no saved value', saved: {}, before: 'off', beforeLabel: 'Off', engineBefore: 0 },
        {
            record: 'a saved value',
            saved: { dither: 1 },
            before: 'tpdf16',
            beforeLabel: 'TPDF 16-bit',
            engineBefore: 1,
        },
    ])('undoes and redoes a Dither choice over $record', async ({ saved, before, beforeLabel, engineBefore }) => {
        openPanel({ ...BASE_VALUES, ...saved });
        const recordBefore = savedValues();
        selectView('Routing');
        expect(choice('Dither mode', beforeLabel)).toHaveAttribute('aria-pressed', 'true');

        await click(choice('Dither mode', 'POW-R 2'));
        await expectHistoryLength(1);
        expect(savedValues()).toEqual({ ...recordBefore, dither: 4 });
        expect(enginePlays('dither')).toBe(4);
        expect(choice('Dither mode', 'POW-R 2')).toHaveAttribute('aria-pressed', 'true');
        expect(choice('Dither mode', beforeLabel)).toHaveAttribute('aria-pressed', 'false');

        await act(() => undo());
        expect(savedValues()).toEqual(recordBefore);
        expect(enginePlays('dither')).toBe(engineBefore);
        expect(getCrustState(DEVICE).patch.dither).toBe(before);
        expect(choice('Dither mode', beforeLabel)).toHaveAttribute('aria-pressed', 'true');
        expect(choice('Dither mode', 'POW-R 2')).toHaveAttribute('aria-pressed', 'false');

        await act(() => redo());
        expect(savedValues()).toEqual({ ...recordBefore, dither: 4 });
        expect(enginePlays('dither')).toBe(4);
        expect(choice('Dither mode', 'POW-R 2')).toHaveAttribute('aria-pressed', 'true');
        expect(choice('Dither mode', beforeLabel)).toHaveAttribute('aria-pressed', 'false');
    });

    it.each([
        { style: 'Punchy', styleIndex: 1, algorithm: 'punchy', algorithmIndex: 1 },
        { style: 'Loud', styleIndex: 2, algorithm: 'wall', algorithmIndex: 7 },
    ])(
        'writes $style and its algorithm over an unsaved record as one undo step',
        async ({ style, styleIndex, algorithm, algorithmIndex }) => {
            openPanel(BASE_VALUES);
            selectView('Routing');

            await click(choice('Limiter style', style));
            await expectHistoryLength(1);
            expect(savedValues()).toEqual({ ...BASE_VALUES, style: styleIndex, algorithm: algorithmIndex });
            expect(audio.updateDeviceParam.mock.calls.map(([, , paramId]) => paramId)).toEqual(['style', 'algorithm']);
            expect(engineAlgorithm()).toBe(algorithmIndex);
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: style.toLowerCase(), algorithm });

            await act(() => undo());
            expect(savedValues()).toEqual(BASE_VALUES);
            expect(enginePlays('style')).toBe(0);
            expect(engineAlgorithm()).toBe(0);
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'transparent', algorithm: 'transparent' });
            expect(choice('Limiter style', 'Transparent')).toHaveAttribute('aria-pressed', 'true');

            await act(() => redo());
            expect(savedValues()).toEqual({ ...BASE_VALUES, style: styleIndex, algorithm: algorithmIndex });
            expect(engineAlgorithm()).toBe(algorithmIndex);
            expect(choice('Limiter style', style)).toHaveAttribute('aria-pressed', 'true');
        }
    );

    it.each([
        { style: 'Transparent', styleBefore: 2, styleIndex: 0, algorithm: 'transparent', algorithmIndex: 0 },
        { style: 'Punchy', styleBefore: 0, styleIndex: 1, algorithm: 'punchy', algorithmIndex: 1 },
        { style: 'Loud', styleBefore: 1, styleIndex: 2, algorithm: 'wall', algorithmIndex: 7 },
    ])(
        'writes $style and its algorithm over a saved record as one undo step',
        async ({ style, styleBefore, styleIndex, algorithm, algorithmIndex }) => {
            const recordBefore = { ...BASE_VALUES, style: styleBefore, algorithm: 4 };
            openPanel(recordBefore);
            selectView('Routing');

            await click(choice('Limiter style', style));
            await expectHistoryLength(1);
            expect(savedValues()).toEqual({ ...BASE_VALUES, style: styleIndex, algorithm: algorithmIndex });
            expect(engineAlgorithm()).toBe(algorithmIndex);
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: style.toLowerCase(), algorithm });

            await act(() => undo());
            expect(savedValues()).toEqual(recordBefore);
            expect(enginePlays('style')).toBe(styleBefore);
            expect(engineAlgorithm()).toBe(4);
            expect(getCrustState(DEVICE).patch.algorithm).toBe('aggressive');

            await act(() => redo());
            expect(savedValues()).toEqual({ ...BASE_VALUES, style: styleIndex, algorithm: algorithmIndex });
            expect(engineAlgorithm()).toBe(algorithmIndex);
            expect(getCrustState(DEVICE).patch.algorithm).toBe(algorithm);
        }
    );

    it('brings back a current style’s algorithm with one write after another was chosen', async () => {
        const recordBefore = { ...BASE_VALUES, style: 2, algorithm: 2 };
        openPanel(recordBefore);
        selectView('Routing');

        await click(choice('Limiter style', 'Loud'));
        await expectHistoryLength(1);
        expect(savedValues()).toEqual({ ...recordBefore, algorithm: 7 });
        expect(audio.updateDeviceParam.mock.calls.map(([, , paramId]) => paramId)).toEqual(['algorithm']);
        expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'wall' });

        await act(() => undo());
        expect(savedValues()).toEqual(recordBefore);
        expect(enginePlays('algorithm')).toBe(2);
        expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'dynamic' });
    });

    it.each([
        { key: 'style', value: 'punchy', encoded: 1, absent: 0 },
        { key: 'algorithm', value: 'bus', encoded: 5, absent: 0 },
        { key: 'satAlgorithm', value: 'tape', encoded: 2, absent: 0 },
        { key: 'multiBand', value: '3band', encoded: 1, absent: 0 },
        { key: 'stereoMode', value: 'ms', encoded: 1, absent: 0 },
        { key: 'dither', value: 'powr2', encoded: 4, absent: 0 },
        { key: 'unityGain', value: true, encoded: 1, absent: 0 },
        { key: 'scHpfEnabled', value: true, encoded: 1, absent: 0 },
        { key: 'satEnabled', value: true, encoded: 1, absent: 0 },
        { key: 'deltaListen', value: true, encoded: 1, absent: 0 },
        { key: 'attackAuto', value: false, encoded: 0, absent: 1 },
        { key: 'releaseAuto', value: false, encoded: 0, absent: 1 },
    ] as const)(
        'removes a first $key write on undo and returns the engine and panel to the default',
        async ({ key, value, encoded, absent }) => {
            openPanel(BASE_VALUES);

            await choose(key, value);
            await expectHistoryLength(1);
            expect(savedValues()[key]).toBe(encoded);
            expect(enginePlays(key)).toBe(encoded);
            expect(getCrustState(DEVICE).patch[key]).toBe(value);

            await act(() => undo());
            expect(savedValues()).toEqual(BASE_VALUES);
            expect(enginePlays(key)).toBe(absent);
            expect(getCrustState(DEVICE).patch[key]).toBe(DEFAULT_CRUST_PATCH[key]);

            await act(() => redo());
            expect(savedValues()[key]).toBe(encoded);
            expect(enginePlays(key)).toBe(encoded);
            expect(getCrustState(DEVICE).patch[key]).toBe(value);
        }
    );

    it.each<{
        key: 'truePeak' | 'style' | 'dither';
        value: CrustPatch['truePeak' | 'style' | 'dither'];
        saved: Record<string, number>;
    }>([
        { key: 'truePeak', value: true, saved: {} },
        { key: 'style', value: 'transparent', saved: {} },
        { key: 'dither', value: 'off', saved: {} },
        { key: 'dither', value: 'powr2', saved: { dither: 4 } },
        { key: 'style', value: 'loud', saved: { style: 2, algorithm: 7 } },
    ])('adds no history when $key is already $value', async ({ key, value, saved }) => {
        openPanel({ ...BASE_VALUES, ...saved });
        const recordBefore = savedValues();

        await choose(key, value);

        expect(historyLength()).toBe(0);
        expect(savedValues()).toEqual(recordBefore);
        expect(audio.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('puts a switch back when the project refuses the write', async () => {
        openPanel(BASE_VALUES);
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: captureProjectRevision(),
            inspectionAvailable: true,
            projectInvariantsValid: true,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });
        const truePeak = screen.getByRole('button', { name: 'True peak' });

        await click(truePeak);

        await waitFor(() => expect(notices).toContainEqual(expect.objectContaining({ level: 'warning' })));
        await waitFor(() => expect(truePeak).toHaveAttribute('aria-pressed', 'true'));
        expect(getCrustState(DEVICE).patch.truePeak).toBe(true);
        expect(savedValues()).toEqual(BASE_VALUES);
        expect(historyLength()).toBe(0);
        expect(audio.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('puts a switch back and says so when the engine refuses the write', async () => {
        openPanel(BASE_VALUES);
        audio.updateDeviceParam.mockImplementationOnce(() => {
            throw new Error('Engine refused True peak');
        });
        const truePeak = screen.getByRole('button', { name: 'True peak' });

        await click(truePeak);

        await waitFor(() => expect(notices).toContainEqual(expect.objectContaining({ level: 'error' })));
        await waitFor(() => expect(truePeak).toHaveAttribute('aria-pressed', 'true'));
        expect(savedValues()).toEqual(BASE_VALUES);
        expect(historyLength()).toBe(0);
    });

    it('loads a record whose algorithm differs from its style without rewriting either', () => {
        const record = { ...BASE_VALUES, algorithm: 4, style: 2 };

        openPanel(record);
        selectView('Routing');

        expect(savedValues()).toEqual(record);
        expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'aggressive' });
        expect(orderDeviceParametersForReplay('crust', savedValues())[0]).toEqual(['style', 2]);
        expect(historyLength()).toBe(0);
        expect(audio.updateDeviceParam).not.toHaveBeenCalled();
    });

    it.each(['transparent', 'punchy', 'loud'] as const)('links %s to the algorithm the style names', (style) => {
        const styleIndex = encodeCrustValue('style', style);
        if (typeof styleIndex !== 'number') {
            throw new TypeError(`No engine index for ${style}`);
        }

        expect(linkedDeviceParameterValues('crust', 'style', styleIndex)).toEqual({
            algorithm: encodeCrustValue('algorithm', algorithmOfStyle(style)),
        });
        expect(ENGINE_ALGORITHM_OF_STYLE[styleIndex]).toBe(encodeCrustValue('algorithm', algorithmOfStyle(style)));
    });

    it('keeps edits on two Crust devices as separate undo steps without coalescing', async () => {
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: TRACK, name: 'Crust', kind: 'audio' }),
                    color: '#123456',
                    devices: [
                        {
                            id: 'crust-a',
                            type: 'crust',
                            name: 'Crust A',
                            bypassed: false,
                            parameterValues: BASE_VALUES,
                        },
                        {
                            id: 'crust-b',
                            type: 'crust',
                            name: 'Crust B',
                            bypassed: false,
                            parameterValues: BASE_VALUES,
                        },
                    ],
                },
            ],
            selectedTrackId: TRACK,
            ghostClips: [],
        });
        crustStore.set({});
        flushAutomergeStorageWrites();
        render(
            <>
                <div data-testid="crust-a-panel">
                    <CrustPanel deviceId="crust-a" />
                </div>
                <div data-testid="crust-b-panel">
                    <CrustPanel deviceId="crust-b" />
                </div>
            </>
        );
        audio.updateDeviceParam.mockClear();

        const panelA = screen.getByTestId('crust-a-panel');
        const panelB = screen.getByTestId('crust-b-panel');
        const truePeakA = within(panelA).getByRole('button', { name: 'True peak' });
        const deltaB = within(panelB).getByRole('button', { name: 'Delta' });

        await click(truePeakA);
        await expectHistoryLength(1);
        expect(audio.updateDeviceParam).toHaveBeenCalledWith(TRACK, 'crust-a', 'truePeak', 0, expect.any(Symbol));
        await click(deltaB);
        await expectHistoryLength(2);
        expect(audio.updateDeviceParam).toHaveBeenCalledWith(TRACK, 'crust-b', 'deltaListen', 1, expect.any(Symbol));

        expect(savedValues('crust-a')).toEqual({ ...BASE_VALUES, truePeak: 0 });
        expect(savedValues('crust-b')).toEqual({ ...BASE_VALUES, deltaListen: 1 });
        expect(truePeakA).toHaveAttribute('aria-pressed', 'false');
        expect(deltaB).toHaveAttribute('aria-pressed', 'true');

        await act(() => undo());
        expect(savedValues('crust-b')).toEqual(BASE_VALUES);
        expect(savedValues('crust-a')).toEqual({ ...BASE_VALUES, truePeak: 0 });
        expect(getCrustState('crust-b').patch.deltaListen).toBe(false);
        expect(deltaB).toHaveAttribute('aria-pressed', 'false');
        expect(truePeakA).toHaveAttribute('aria-pressed', 'false');
        expect(audio.updateDeviceParam).toHaveBeenCalledWith(TRACK, 'crust-b', 'deltaListen', 0);

        await act(() => undo());
        expect(savedValues('crust-a')).toEqual(BASE_VALUES);
        expect(getCrustState('crust-a').patch.truePeak).toBe(true);
        expect(truePeakA).toHaveAttribute('aria-pressed', 'true');
        expect(audio.updateDeviceParam).toHaveBeenCalledWith(TRACK, 'crust-a', 'truePeak', 1);
    });

    it('serializes rapid back-to-back style and algorithm clicks into two undo steps', async () => {
        openPanel(BASE_VALUES);
        selectView('Routing');
        const loud = choice('Limiter style', 'Loud');
        const originalWait = automergeStorage.waitForAutomergeSnapshotTransaction;
        const firstStarted = Promise.withResolvers<void>();
        const releaseFirst = Promise.withResolvers<void>();
        const waitSpy = vi
            .spyOn(automergeStorage, 'waitForAutomergeSnapshotTransaction')
            .mockImplementationOnce(async (transaction) => {
                firstStarted.resolve();
                await releaseFirst.promise;
                return originalWait(transaction);
            });

        try {
            fireEvent.click(loud);
            await firstStarted.promise;
            selectView('Limiter');
            fireEvent.click(choice('Limiter algorithm', 'Punchy'));
            releaseFirst.resolve();

            await expectHistoryLength(2);
            expect(waitSpy).toHaveBeenCalledTimes(2);
            expect(savedValues()).toEqual({ ...BASE_VALUES, style: 2, algorithm: 1 });
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'punchy' });
            expect(choice('Limiter algorithm', 'Punchy')).toHaveAttribute('aria-pressed', 'true');
            expect(engineAlgorithm()).toBe(1);

            await act(() => undo());
            expect(savedValues()).toEqual({ ...BASE_VALUES, style: 2, algorithm: 7 });
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'loud', algorithm: 'wall' });
            expect(choice('Limiter algorithm', 'Wall')).toHaveAttribute('aria-pressed', 'true');
            expect(enginePlays('algorithm')).toBe(7);

            await act(() => undo());
            expect(savedValues()).toEqual(BASE_VALUES);
            expect(getCrustState(DEVICE).patch).toMatchObject({ style: 'transparent', algorithm: 'transparent' });
            expect(choice('Limiter algorithm', 'Transparent')).toHaveAttribute('aria-pressed', 'true');
            expect(engineAlgorithm()).toBe(0);
        } finally {
            releaseFirst.resolve();
            waitSpy.mockRestore();
        }
    });
});
