import { change, clone, getObjectId } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { CrumbsPanel } from '#/modules/Crumbs/presentations/views';
import { setCrumbsEventBus } from '#/modules/Crumbs/stores';
import { initCrumbsDeviceStatePersistence, syncCrumbsNativeInstances } from '#/modules/Crumbs/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { createCrumbsSampleProjectAccess } from '../createCrumbsSampleProjectAccess';
import { initDeviceStateReconciliation } from '../initDeviceStateReconciliation';
import { captureOfflineDeviceSetup } from '../prepareOfflineDeviceSetup';
import { registerProjectSlotProjections } from '../registerProjectSlotProjections';

const native = vi.hoisted(() => ({
    invoke: vi.fn<SourdawDesktopBridge['invoke']>(() => Promise.resolve(undefined)),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
    retireCrumbsWorkletsForRootReplacement: vi.fn(() => ({ token: Symbol('root'), trackIds: [], diagnostics: [] })),
}));

type Root = { tracks: { tracks: Track[] } };
type Boundary = 'telemetry' | 'peaks';
type HeldNative = {
    boundary: Boundary;
    entered: PromiseWithResolvers<void>;
    response: PromiseWithResolvers<unknown>;
    consumed: boolean;
};

const FIRST_PEAKS = [-0.9, 0.8, -0.7, 0.6];
const SECOND_PEAKS = [-0.2, 0.3, -0.1, 0.4];
const TRACK = 'crumbs-app-track';
let fixtureSequence = 0;
let incarnationSequence = 0;
const incarnations = new Map<string, string>();
let deviceId: string;
let held: HeldNative | undefined;
const modeWaiters = new Map<number, () => void>();
let panel: HTMLElement;
let paint: MockInstance<CanvasRenderingContext2D['fillRect']>;
let disposeReconciliation: () => void;
let disposeProjection: () => void;
let disposePersistence: () => void;
let disposeNative: () => void;
let desktopBridgeDescriptor: PropertyDescriptor | undefined;

function device(): Track['devices'][number] {
    return { id: deviceId, name: 'Crumbs', type: 'builtin-crumbs', bypassed: false, parameterValues: {} };
}

function root() {
    const document = getCrdtDoc<Root>('root');
    if (!document) {
        throw new Error('Expected the actual committed root');
    }
    return document;
}

function rawDevice() {
    const current = root().tracks.tracks.find((track) => track.id === TRACK)?.devices[0];
    if (!current) {
        throw new Error('Expected the committed Crumbs device');
    }
    return current;
}

function editDevices(edit: (devices: Track['devices']) => void): void {
    mutateCrdtDoc<Root>({
        id: 'root',
        changeFn: (document) => {
            const owner = document.tracks.tracks.find((track) => track.id === TRACK);
            if (!owner) {
                throw new Error('Expected the committed owner track');
            }
            edit(owner.devices);
        },
    });
}

function modeCompletions(): number {
    return native.invoke.mock.calls.filter(([command]) => command === 'set_crumbs_mode').length;
}

async function awaitModeCompletions(count: number): Promise<void> {
    if (modeCompletions() < count) {
        const settled = Promise.withResolvers<void>();
        modeWaiters.set(count, settled.resolve);
        await settled.promise;
    }
    expect(modeCompletions()).toBe(count);
}

function drop(path: string, target: HTMLElement = panel): void {
    const file = new File([new Uint8Array([0])], path.slice(1), { type: 'audio/wav' });
    Object.defineProperty(file, 'path', { value: path });
    fireEvent.drop(target, { dataTransfer: { files: [file] } });
}

async function beginHeldDrop(boundary: Boundary): Promise<HeldNative> {
    const request: HeldNative = {
        boundary,
        entered: Promise.withResolvers<void>(),
        response: Promise.withResolvers<unknown>(),
        consumed: false,
    };
    held = request;
    await act(async () => {
        drop('/a.wav');
        await request.entered.promise;
    });
    await waitFor(() =>
        expect(rawDevice().deviceState).toMatchObject({ data: { activeSample: { filePath: '/a.wav' } } })
    );
    expect(screen.getByText('a.wav', { exact: true })).toBeInTheDocument();
    return request;
}

async function finishCurrentDrop(path: string, count: number): Promise<void> {
    await act(async () => {
        drop(path);
        await awaitModeCompletions(count);
    });
    expect(screen.getByText(path.slice(1), { exact: true })).toBeInTheDocument();
}

/** A peak reply as the preload carries it: the addon's little-endian `f32` bytes. */
function peakBytes(peaks: unknown): Uint8Array {
    if (!Array.isArray(peaks)) {
        throw new TypeError('Expected waveform peaks');
    }
    const view = new DataView(new ArrayBuffer(peaks.length * Float32Array.BYTES_PER_ELEMENT));
    for (const [index, value] of peaks.entries()) {
        view.setFloat32(index * Float32Array.BYTES_PER_ELEMENT, Number(value), true);
    }
    return new Uint8Array(view.buffer);
}

function expectSecondWaveform(): void {
    const calls = paint.mock.calls.slice(-3);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual([0, 0, 240, 64]);
    expect(calls[1]?.[1]).toBeCloseTo(22.4);
    expect(calls[1]?.[3]).toBeCloseTo(16);
    expect(calls[2]?.[1]).toBeCloseTo(19.2);
}

async function setupAuthorityFixture({
    nativeEnabled,
    initialDeviceState,
}: {
    nativeEnabled: boolean;
    initialDeviceState?: Track['devices'][number]['deviceState'];
}): Promise<void> {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    fillActionDispatchRegisteredPorts();
    setCrumbsEventBus({ emit: () => Promise.resolve() });
    desktopBridgeDescriptor = Object.getOwnPropertyDescriptor(window, 'sourdaw');
    if (nativeEnabled) {
        Object.defineProperty(window, 'sourdaw', {
            configurable: true,
            value: {
                invoke: native.invoke,
                invokeBinaryResponse: async (command, input) => peakBytes(await native.invoke(command, input)),
                listen: () => () => {},
            } satisfies Pick<SourdawDesktopBridge, 'invoke' | 'invokeBinaryResponse' | 'listen'>,
        });
    } else {
        Reflect.deleteProperty(window, 'sourdaw');
    }
    deviceId = `crumbs-app-${++fixtureSequence}`;
    held = undefined;
    modeWaiters.clear();
    native.invoke.mockReset();
    incarnations.clear();
    native.invoke.mockImplementation(async (command, input) => {
        const sampleArgument = input?.[1];
        if (command === 'set_crumbs_mode') {
            modeWaiters.get(modeCompletions())?.();
            return undefined;
        }
        if (command === 'create_crumbs') {
            if (typeof input?.[0] !== 'string') {
                throw new TypeError('Expected instance id');
            }
            incarnations.set(input[0], String(++incarnationSequence));
            return { attached: true };
        }
        if (command === 'destroy_crumbs') {
            if (typeof input?.[0] === 'string') {
                incarnations.delete(input[0]);
            }
            return undefined;
        }
        if (command === 'get_crumbs_recording_state') {
            if (typeof input?.[0] !== 'string') {
                throw new TypeError('Expected instance id');
            }
            const incarnation = incarnations.get(input[0]);
            if (!incarnation) {
                throw new Error('Missing instance');
            }
            return {
                instance_id: input[0],
                instance_incarnation: incarnation,
                take_id: '0',
                revision: '0',
                phase: 'idle',
                first_input: null,
                failure: null,
            };
        }
        if (command === 'load_sample') {
            if (input?.[2] !== undefined && (typeof input[0] !== 'string' || input[2] !== incarnations.get(input[0]))) {
                throw new Error('Stale instance incarnation');
            }
            if (sampleArgument === '/corrupt.wav') {
                throw new Error('Invalid WAV header');
            }
            let sampleId = 2;
            if (sampleArgument === '/a.wav') {
                sampleId = 1;
            }
            return {
                sampleId,
                sampleRate: 48000,
                channels: 1,
                frameCount: sampleId * 1000,
                durationSecs: sampleId / 48,
                detectedRoot: 60,
                detectedBpm: null,
                category: 'tonal',
                decodeWarningCount: 0,
                decodeWarnings: [],
            };
        }
        const telemetry = command === 'get_crumbs_dropped_sample_writes';
        const peaks = command === 'get_waveform_peaks';
        if (
            held &&
            !held.consumed &&
            ((telemetry && held.boundary === 'telemetry') ||
                (peaks && sampleArgument === 1 && held.boundary === 'peaks'))
        ) {
            held.consumed = true;
            held.entered.resolve();
            return held.response.promise;
        }
        if (telemetry || command === 'get_crumbs_position') {
            return 0;
        }
        if (peaks) {
            if (sampleArgument === 1) {
                return FIRST_PEAKS;
            }
            return SECOND_PEAKS;
        }
        return undefined;
    });
    vi.stubGlobal(
        'ResizeObserver',
        class implements ResizeObserver {
            constructor(private readonly callback: ResizeObserverCallback) {}
            observe(): void {
                this.callback([], this);
            }
            unobserve(): void {}
            disconnect(): void {}
        }
    );
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 240, 64));
    const context = document.createElement('canvas').getContext('2d');
    if (!context) {
        throw new Error('Expected the test drawing context');
    }
    paint = vi.spyOn(context, 'fillRect');
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Crumbs app waveform authority');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    projectStore.set({ ...defaultProjectStoreState, loading: false, createdAt: 100, updatedAt: 100 });
    disposeReconciliation = initDeviceStateReconciliation();
    disposeProjection = setupProjectionBridge();
    disposePersistence = initCrumbsDeviceStatePersistence();
    disposeNative = syncCrumbsNativeInstances();
    const track = createTrack({ id: TRACK, name: 'Sampler', kind: 'midi', withoutDefaultDevice: true });
    const unrelated = createTrack({ id: 'ordinary-track', name: 'Ordinary', kind: 'midi', withoutDefaultDevice: true });
    const initialDevice = device();
    if (initialDeviceState !== undefined) {
        initialDevice.deviceState = initialDeviceState;
    }
    trackStore.set({
        tracks: [{ ...track, devices: [initialDevice] }, unrelated],
        selectedTrackId: TRACK,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    const view = render(<CrumbsPanel deviceId={deviceId} />);
    const mounted = view.container.querySelector<HTMLElement>('[aria-label="Crumbs controls"]');
    if (!mounted) {
        throw new Error('The actual Crumbs panel must mount');
    }
    panel = mounted;
    if (nativeEnabled) {
        await waitFor(() => expect(screen.getByText('Ready', { exact: true })).toBeInTheDocument());
    }
}

afterEach(async () => {
    cleanup();
    disposeReconciliation();
    disposeProjection();
    disposePersistence();
    trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
    flushAutomergeStorageWrites();
    const created = native.invoke.mock.calls.filter(([command]) => command === 'create_crumbs');
    for (const [, input] of created) {
        if (typeof input?.[0] !== 'string') {
            throw new TypeError('Expected the created native instance identity');
        }
        const createdId = input[0];
        await waitFor(() =>
            expect(
                native.invoke.mock.calls.some(
                    ([command, value]) => command === 'destroy_crumbs' && value?.[0] === createdId
                )
            ).toBe(true)
        );
    }
    disposeNative();
    removeCrdtDoc('root');
    removeCrdtDoc('unrelated-waveform-document');
    configureAutomergeStoragePort(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (desktopBridgeDescriptor) {
        Object.defineProperty(window, 'sourdaw', desktopBridgeDescriptor);
    } else {
        Reflect.deleteProperty(window, 'sourdaw');
    }
});

describe('Crumbs waveform authority from the actual application producer', () => {
    beforeEach(() => setupAuthorityFixture({ nativeEnabled: true }));

    it('reports a failed panel drop without replacing the current sample', async () => {
        const controls = within(panel);

        drop('/corrupt.wav');
        expect(await controls.findByRole('alert')).toHaveTextContent(
            'Could not load the sample. Try another audio file.'
        );
        expect(controls.getByText('No sample', { exact: true })).toBeInTheDocument();

        await finishCurrentDrop('/a.wav', 1);
        expect(controls.queryByRole('alert')).not.toBeInTheDocument();

        drop('/corrupt.wav');
        expect(await controls.findByRole('alert')).toHaveTextContent(
            'Could not load the sample. Try another audio file.'
        );
        expect(controls.getByText('a.wav', { exact: true })).toBeInTheDocument();
        expect(rawDevice().deviceState).toMatchObject({ data: { activeSample: { filePath: '/a.wav' } } });
    });

    it('clears the outgoing sample when an empty project reuses the device identity', async () => {
        const emptyProject = clone(root());
        await finishCurrentDrop('/a.wav', 1);
        expect(screen.getByText('a.wav', { exact: true })).toBeInTheDocument();
        const projectedA = trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices[0];
        if (!projectedA) {
            throw new Error('Expected the projected Crumbs device');
        }
        expect(captureOfflineDeviceSetup(projectedA)).toMatchObject({
            kind: 'builtin-crumbs',
            value: { filePath: '/a.wav' },
        });

        await act(async () => {
            replaceCrdtDoc({ id: 'root', doc: emptyProject });
            projectCrdtToStores({ resetProjections: true });
        });
        expect(screen.queryByText('a.wav', { exact: true })).not.toBeInTheDocument();
        const projectedB = trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices[0];
        if (!projectedB) {
            throw new Error('Expected the replacement Crumbs device');
        }
        const capturedB = captureOfflineDeviceSetup(projectedB);
        expect(capturedB.kind).toBe('builtin-crumbs');
        if (capturedB.kind !== 'builtin-crumbs') {
            throw new Error('Expected Crumbs offline capture');
        }
        expect(capturedB.value?.filePath ?? null).toBeNull();

        await act(async () => {
            fireEvent.click(within(panel).getByRole('tab', { name: 'Slice' }));
            await awaitModeCompletions(2);
            flushAutomergeStorageWrites();
        });
        await waitFor(() =>
            expect(rawDevice().deviceState).toMatchObject({ data: { mode: 'slice', activeSample: null } })
        );
    });

    it('replaces the native carrier for an empty same-ID project without resetting projections', async () => {
        const emptyProject = clone(root());
        await finishCurrentDrop('/a.wav', 1);
        const aIncarnation = incarnations.get(deviceId);
        expect(aIncarnation).toBeDefined();
        expect(native.invoke).toHaveBeenCalledWith('load_sample', [deviceId, '/a.wav', aIncarnation]);
        const beforeReplacement = native.invoke.mock.calls.length;

        await act(async () => {
            replaceCrdtDoc({ id: 'root', doc: emptyProject });
            projectCrdtToStores({ resetProjections: false });
        });
        await waitFor(() => {
            const calls = native.invoke.mock.calls.slice(beforeReplacement);
            const destroy = calls.findIndex(
                ([command, input]) => command === 'destroy_crumbs' && input?.[0] === deviceId
            );
            const create = calls.findIndex(
                ([command, input]) => command === 'create_crumbs' && input?.[0] === deviceId
            );
            expect(destroy).toBeGreaterThanOrEqual(0);
            expect(create).toBeGreaterThan(destroy);
        });
        expect(
            native.invoke.mock.calls
                .slice(beforeReplacement)
                .some(
                    ([command, input]) => command === 'load_sample' && input?.[0] === deviceId && input[1] === '/a.wav'
                )
        ).toBe(false);
    });

    it('loads a panel drop on the successor carrier after projection and outgoing destruction settle', async () => {
        const emptyProject = clone(root());
        await finishCurrentDrop('/a.wav', 1);
        const outgoingIncarnation = incarnations.get(deviceId);
        expect(outgoingIncarnation).toBeDefined();
        const destroyEntered = Promise.withResolvers<void>();
        const destroyResponse = Promise.withResolvers<void>();
        const loadEntered = Promise.withResolvers<void>();
        const loadResponse = Promise.withResolvers<void>();
        const invoke = native.invoke.getMockImplementation();
        if (!invoke) {
            throw new Error('Expected the desktop command fixture');
        }
        let holdDestroy = true;
        native.invoke.mockImplementation(async (command, input) => {
            if (command === 'destroy_crumbs' && input?.[0] === deviceId && holdDestroy) {
                holdDestroy = false;
                destroyEntered.resolve();
                await destroyResponse.promise;
            }
            if (command === 'load_sample' && input?.[1] === '/successor.wav') {
                loadEntered.resolve();
                await loadResponse.promise;
            }
            return invoke(command, input);
        });
        const beforeReplacement = native.invoke.mock.calls.length;
        const successorLoads = () =>
            native.invoke.mock.calls.filter(
                ([command, input]) => command === 'load_sample' && input?.[1] === '/successor.wav'
            );

        disposeProjection();
        let projectionDeferred = true;
        try {
            await act(async () => {
                replaceCrdtDoc({ id: 'root', doc: emptyProject });
                await destroyEntered.promise;
            });
            expect(rawDevice().deviceState?.data.activeSample ?? null).toBeNull();
            await act(async () => {
                drop('/successor.wav');
            });
            expect(within(panel).getByText('Loading...', { exact: true })).toBeInTheDocument();
            expect(successorLoads()).toHaveLength(0);
            expect(incarnations.get(deviceId)).toBe(outgoingIncarnation);

            await act(async () => {
                projectCrdtToStores({ resetProjections: false });
                disposeProjection = setupProjectionBridge();
                projectionDeferred = false;
            });
            expect(successorLoads()).toHaveLength(0);
            expect(incarnations.get(deviceId)).toBe(outgoingIncarnation);
            expect(within(panel).queryByText('a.wav', { exact: true })).not.toBeInTheDocument();

            await act(async () => {
                destroyResponse.resolve();
                await loadEntered.promise;
            });
            const successorIncarnation = incarnations.get(deviceId);
            expect(successorIncarnation).toBeDefined();
            expect(successorIncarnation).not.toBe(outgoingIncarnation);
            expect(successorLoads()).toEqual([['load_sample', [deviceId, '/successor.wav', successorIncarnation]]]);
            expect(within(panel).getByText('Loading...', { exact: true })).toBeInTheDocument();

            await act(async () => {
                loadResponse.resolve();
            });
            await waitFor(() => {
                expect(within(panel).getByText('successor.wav', { exact: true })).toBeInTheDocument();
                expect(within(panel).getByText('Ready', { exact: true })).toBeInTheDocument();
            });
            flushAutomergeStorageWrites();
            expect(rawDevice().deviceState).toMatchObject({
                data: { activeSample: { filePath: '/successor.wav', fileName: 'successor.wav' } },
            });
            const projected = trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices[0];
            if (!projected) {
                throw new Error('Expected the successor Crumbs device');
            }
            expect(captureOfflineDeviceSetup(projected, { projectOnly: true, calibration: null })).toMatchObject({
                kind: 'builtin-crumbs',
                value: { filePath: '/successor.wav' },
            });
            expect(successorLoads()).toHaveLength(1);
            expect(
                native.invoke.mock.calls
                    .slice(beforeReplacement)
                    .some(([command, input]) => command === 'load_sample' && input?.[1] === '/a.wav')
            ).toBe(false);
        } finally {
            await act(async () => {
                destroyResponse.resolve();
                loadResponse.resolve();
                if (projectionDeferred) {
                    projectCrdtToStores({ resetProjections: false });
                    disposeProjection = setupProjectionBridge();
                }
            });
        }
    });

    it('restores the saved successor sample on a fresh same-ID carrier without resetting projections', async () => {
        const savedB = change(clone(root()), (document) => {
            const target = document.tracks.tracks.find((track) => track.id === TRACK)?.devices[0];
            if (!target) {
                throw new Error('Expected the successor device');
            }
            target.deviceState = {
                version: 1,
                data: {
                    mode: 'quick',
                    activeSample: {
                        sampleId: 2,
                        sampleRate: 48000,
                        channels: 1,
                        frameCount: 2000,
                        durationSecs: 2000 / 48000,
                        detectedRoot: 60,
                        detectedBpm: null,
                        category: 'tonal',
                        filePath: '/b.wav',
                        fileName: 'b.wav',
                    },
                },
            };
        });
        await finishCurrentDrop('/a.wav', 1);
        const aIncarnation = incarnations.get(deviceId);
        expect(aIncarnation).toBeDefined();
        expect(native.invoke).toHaveBeenCalledWith('load_sample', [deviceId, '/a.wav', aIncarnation]);
        const beforeReplacement = native.invoke.mock.calls.length;
        await act(async () => {
            replaceCrdtDoc({ id: 'root', doc: savedB });
            projectCrdtToStores({ resetProjections: false });
        });
        await waitFor(() => {
            const calls = native.invoke.mock.calls.slice(beforeReplacement);
            const destroy = calls.findIndex(
                ([command, input]) => command === 'destroy_crumbs' && input?.[0] === deviceId
            );
            const create = calls.findIndex(
                ([command, input]) => command === 'create_crumbs' && input?.[0] === deviceId
            );
            expect(destroy).toBeGreaterThanOrEqual(0);
            expect(create).toBeGreaterThan(destroy);
            const bIncarnation = incarnations.get(deviceId);
            expect(bIncarnation).toBeDefined();
            expect(bIncarnation).not.toBe(aIncarnation);
            expect(
                calls.some(
                    ([command, input]) =>
                        command === 'load_sample' &&
                        input?.[0] === deviceId &&
                        input[1] === '/b.wav' &&
                        input[2] === bIncarnation
                )
            ).toBe(true);
        });
        expect(
            native.invoke.mock.calls
                .slice(beforeReplacement)
                .some(
                    ([command, input]) => command === 'load_sample' && input?.[0] === deviceId && input[1] === '/a.wav'
                )
        ).toBe(false);
        expect(await screen.findByText('b.wav', { exact: true })).toBeInTheDocument();
        const projectedB = trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices[0];
        if (!projectedB) {
            throw new Error('Expected the successor device');
        }
        expect(captureOfflineDeviceSetup(projectedB)).toMatchObject({
            kind: 'builtin-crumbs',
            value: { filePath: '/b.wav' },
        });
    });

    it('preserves the saved successor mode when a queued drop cannot load after a restore refusal', async () => {
        await finishCurrentDrop('/saved.wav', 1);
        const savedB = change(clone(root()), (document) => {
            const target = document.tracks.tracks.find((track) => track.id === TRACK)?.devices[0];
            if (!target?.deviceState) {
                throw new Error('Expected the saved successor device');
            }
            target.deviceState.data.mode = 'slice';
        });
        const modeRequested = Promise.withResolvers<void>();
        const modeResponse = Promise.withResolvers<void>();
        const invoke = native.invoke.getMockImplementation();
        if (!invoke) {
            throw new Error('Expected the desktop command fixture');
        }
        native.invoke.mockImplementation((command, input) => {
            if (command === 'set_crumbs_mode' && input?.[1] === 'slice') {
                modeRequested.resolve();
                return modeResponse.promise;
            }
            return invoke(command, input);
        });

        await act(async () => {
            replaceCrdtDoc({ id: 'root', doc: savedB });
            projectCrdtToStores({ resetProjections: false });
            await modeRequested.promise;
        });
        expect(screen.getByText('saved.wav', { exact: true })).toBeInTheDocument();
        expect(screen.getByText('Loading...', { exact: true })).toBeInTheDocument();
        await act(async () => {
            drop('/refused.wav');
        });

        await act(async () => {
            modeResponse.reject(new Error('Native mode restoration refused'));
        });
        flushAutomergeStorageWrites();
        expect(screen.getByText('Engine unavailable', { exact: true })).toBeInTheDocument();
        expect(
            native.invoke.mock.calls.some(
                ([command, input]) => command === 'load_sample' && input?.[1] === '/refused.wav'
            )
        ).toBe(false);
        expect(rawDevice().deviceState).toMatchObject({
            data: { mode: 'slice', activeSample: { filePath: '/saved.wav' } },
        });
        expect(within(panel).getByRole('tab', { name: 'Slice', selected: true })).toBeInTheDocument();
    });

    it('retains a pending owner when another actual Crumbs device loads independently', async () => {
        const request = await beginHeldDrop('peaks');
        const otherId = `${deviceId}-independent`;
        await act(async () => {
            mutateCrdtDoc<Root>({
                id: 'root',
                changeFn: (document) => {
                    const other = document.tracks.tracks.find((track) => track.id === 'ordinary-track');
                    if (!other) {
                        throw new Error('Expected the independent track');
                    }
                    other.devices.push({ ...device(), id: otherId });
                },
            });
        });
        const view = render(<CrumbsPanel deviceId={otherId} />);
        const otherPanel = view.container.querySelector<HTMLElement>('[aria-label="Crumbs controls"]');
        if (!otherPanel) {
            throw new Error('Expected the independent Crumbs panel');
        }
        await waitFor(() => expect(within(otherPanel).getByText('Ready', { exact: true })).toBeInTheDocument());
        await act(async () => {
            drop('/b.wav', otherPanel);
            await awaitModeCompletions(1);
        });
        expect(within(otherPanel).getByText('b.wav', { exact: true })).toBeInTheDocument();
        paint.mockClear();
        await act(async () => {
            request.response.resolve(FIRST_PEAKS);
            await awaitModeCompletions(2);
        });
        expect(within(panel).getByText('a.wav', { exact: true })).toBeInTheDocument();
        expect(paint.mock.calls.slice(-2)[0]?.[1]).toBeCloseTo(6.4);
        expect(native.invoke).toHaveBeenCalledWith('get_waveform_peaks', [deviceId, 1, 0, 0]);
        expect(native.invoke).toHaveBeenCalledWith('get_waveform_peaks', [otherId, 2, 0, 0]);
    });

    it('keeps its own metadata mirror, ordinary parameter action and unrelated document edits admitted', async () => {
        const access = createCrumbsSampleProjectAccess();
        const authority = access.capture(deviceId);
        expect(authority).not.toBeNull();
        const objectId = getObjectId(rawDevice());
        const request = await beginHeldDrop('peaks');
        expect(getObjectId(rawDevice())).toBe(objectId);
        expect(access.capture(deviceId)).toBe(authority);

        await act(async () => {
            await executeAppAction({
                type: 'setDeviceParameter',
                payload: { expectedTrackId: TRACK, deviceId, paramId: 'tune', value: 5 },
            });
            await executeAppAction({ type: 'renameTrack', payload: { trackId: 'ordinary-track', name: 'Renamed' } });
            flushAutomergeStorageWrites();
            createCrdtDoc('unrelated-waveform-document');
            mutateCrdtDoc({
                id: 'unrelated-waveform-document',
                changeFn: (document) => {
                    document.note = 'ordinary';
                },
            });
        });
        expect(rawDevice().parameterValues.tune).toBe(5);
        expect(root().tracks.tracks.find((track) => track.id === 'ordinary-track')?.name).toBe('Renamed');
        expect(getObjectId(rawDevice())).toBe(objectId);
        expect(access.capture(deviceId)).toBe(authority);
        await act(async () => {
            request.response.resolve(FIRST_PEAKS);
            await awaitModeCompletions(1);
        });
        expect(screen.getByText('a.wav', { exact: true })).toBeInTheDocument();
        expect(paint.mock.calls.slice(-2)[0]?.[1]).toBeCloseTo(6.4);
        expect(rawDevice().deviceState).toMatchObject({ data: { activeSample: { filePath: '/a.wav', sampleId: 1 } } });
        access.dispose();
    });

    it.each(['telemetry', 'peaks'] as const)('keeps rendered B paired after A settles from %s', async (boundary) => {
        const request = await beginHeldDrop(boundary);
        await finishCurrentDrop('/b.wav', 1);
        expectSecondWaveform();
        paint.mockClear();
        await act(async () => {
            if (boundary === 'telemetry') {
                request.response.resolve(0);
            } else {
                request.response.resolve(FIRST_PEAKS);
            }
            await request.response.promise;
        });
        expect(modeCompletions()).toBe(1);
        expect(screen.getByText('b.wav', { exact: true })).toBeInTheDocument();
        expect(rawDevice().deviceState).toMatchObject({ data: { activeSample: { filePath: '/b.wav' } } });
        expect(paint).not.toHaveBeenCalled();
    });

    it.each([
        ['telemetry', 'root'],
        ['peaks', 'root'],
        ['telemetry', 'root-recreate'],
        ['peaks', 'root-recreate'],
        ['telemetry', 'device'],
        ['peaks', 'device'],
        ['telemetry', 'device-ABA'],
        ['peaks', 'device-ABA'],
        ['telemetry', 'type-ABA'],
        ['peaks', 'type-ABA'],
        ['telemetry', 'duplicate'],
        ['peaks', 'duplicate'],
        ['telemetry', 'owner-ABA'],
        ['peaks', 'owner-ABA'],
        ['telemetry', 'owner-id-ABA'],
        ['peaks', 'owner-id-ABA'],
    ] as const)('refuses outgoing %s publication after actual %s replacement', async (boundary, replacement) => {
        const request = await beginHeldDrop(boundary);
        const saved = clone(root());
        // The required post-replacement rebuild builds an empty successor carrier;
        // keep its saved sample empty so the stale outgoing sample publication remains observable.
        const emptySuccessor = () =>
            change(clone(saved), (document) => {
                const target = document.tracks.tracks.find((track) => track.id === TRACK)?.devices[0];
                if (!target) {
                    throw new Error('Expected the successor Crumbs device');
                }
                target.deviceState = { version: 1, data: { mode: 'quick', activeSample: null } };
            });
        const installation = captureProjectRootIdentity();
        const replacesRoot = replacement === 'root' || replacement === 'root-recreate';
        // Non-root replacements keep the view on its preceding projection while committed
        // truth changes: this is the window before native cleanup; no newer load/leaf may
        // mask the lifetime guard. Root/root-recreate keep projection active so the required
        // rebuild hydrates the new empty successor tracks instead of the outgoing view.
        if (!replacesRoot) {
            disposeProjection();
        }
        await act(async () => {
            if (replacement === 'root') {
                replaceCrdtDoc({ id: 'root', doc: emptySuccessor() });
                expect(captureProjectRootIdentity()).not.toBe(installation);
            } else if (replacement === 'root-recreate') {
                removeCrdtDoc('root');
                replaceCrdtDoc({ id: 'root', doc: emptySuccessor() });
                expect(captureProjectRootIdentity()).not.toBe(installation);
            } else if (replacement === 'device') {
                editDevices((devices) => {
                    devices.splice(0, 1, device());
                });
            } else if (replacement === 'duplicate') {
                editDevices((devices) => {
                    devices.push(device());
                });
                editDevices((devices) => {
                    devices.pop();
                });
            } else if (replacement === 'type-ABA') {
                editDevices((devices) => {
                    const target = devices[0];
                    if (!target) {
                        throw new Error('Missing device');
                    }
                    target.type = 'builtin-yeast';
                });
                replaceCrdtDocInLineage({ id: 'root', doc: clone(saved) });
                expect(captureProjectRootIdentity()).toBe(installation);
            } else if (replacement === 'owner-id-ABA') {
                for (const ownerId of ['replacement-owner-id', TRACK]) {
                    mutateCrdtDoc<Root>({
                        id: 'root',
                        changeFn: (document) => {
                            const owner = document.tracks.tracks[0];
                            if (!owner) {
                                throw new Error('Expected the existing owner');
                            }
                            owner.id = ownerId;
                        },
                    });
                }
                expect(captureProjectRootIdentity()).toBe(installation);
                expect(getObjectId(root().tracks.tracks[0])).toBe(getObjectId(saved.tracks.tracks[0]));
                expect(getObjectId(rawDevice())).toBe(getObjectId(saved.tracks.tracks[0]?.devices[0]));
            } else if (replacement === 'owner-ABA') {
                mutateCrdtDoc<Root>({
                    id: 'root',
                    changeFn: (document) => {
                        const first = document.tracks.tracks[0];
                        if (!first) {
                            throw new Error('Expected the first owner');
                        }
                        first.devices = [];
                        document.tracks.tracks.push({
                            ...createTrack({
                                id: 'other-owner',
                                name: 'Other',
                                kind: 'midi',
                                withoutDefaultDevice: true,
                            }),
                            devices: [device()],
                        });
                    },
                });
                replaceCrdtDocInLineage({ id: 'root', doc: clone(saved) });
                expect(captureProjectRootIdentity()).toBe(installation);
            } else {
                editDevices((devices) => {
                    devices.splice(0, 1);
                });
                replaceCrdtDocInLineage({ id: 'root', doc: clone(saved) });
                expect(captureProjectRootIdentity()).toBe(installation);
                expect(getObjectId(rawDevice())).toBe(getObjectId(saved.tracks.tracks[0]?.devices[0]));
            }
        });
        if (!replacesRoot) {
            disposeProjection = setupProjectionBridge();
        }
        paint.mockClear();
        const modesBeforeOldCompletion = modeCompletions();
        await act(async () => {
            if (boundary === 'telemetry') {
                request.response.resolve(0);
            } else {
                request.response.resolve(FIRST_PEAKS);
            }
            await request.response.promise;
        });
        expect(modeCompletions()).toBe(modesBeforeOldCompletion);
        const expectedSampleCount = replacement === 'root' || replacement === 'root-recreate' ? 0 : 1;
        expect(screen.queryAllByText('a.wav', { exact: true })).toHaveLength(expectedSampleCount);
        expect(paint).not.toHaveBeenCalled();
        if (boundary === 'telemetry') {
            expect(
                native.invoke.mock.calls.filter(
                    ([command, input]) => command === 'get_waveform_peaks' && input?.[1] === 1
                )
            ).toEqual([]);
        }
        await act(async () => {
            projectCrdtToStores();
        });
        const currentPanel = screen
            .getByRole('tablist', { name: 'Sampler mode' })
            .closest<HTMLElement>('[aria-label="Crumbs controls"]');
        if (!currentPanel) {
            throw new Error('Expected the current Crumbs panel');
        }
        await act(async () => {
            drop('/b.wav', currentPanel);
        });
        await waitFor(() => expect(screen.getByText('b.wav', { exact: true })).toBeInTheDocument());
        await waitFor(() => expectSecondWaveform());
        expect(modeCompletions()).toBeGreaterThan(modesBeforeOldCompletion);
    });
});

describe('Crumbs project replacement in the browser', () => {
    beforeEach(() =>
        setupAuthorityFixture({
            nativeEnabled: false,
            initialDeviceState: {
                version: 1,
                data: {
                    mode: 'quick',
                    activeSample: {
                        sampleId: 1,
                        sampleRate: 48000,
                        channels: 1,
                        frameCount: 1000,
                        durationSecs: 1000 / 48000,
                        detectedRoot: 60,
                        detectedBpm: null,
                        category: 'tonal',
                        filePath: '/a.wav',
                        fileName: 'a.wav',
                    },
                },
            },
        })
    );

    it('explains unsupported audio drops in the browser without reporting nonaudio drops', async () => {
        const controls = within(panel);

        await act(async () => drop('/notes.txt'));
        expect(controls.queryByRole('alert')).not.toBeInTheDocument();

        drop('/sample.wav');
        expect(await controls.findByRole('alert')).toHaveTextContent(
            'File drops require the desktop app. Use the sample browser to load audio.'
        );
        expect(controls.getByText('a.wav', { exact: true })).toBeInTheDocument();
    });

    it.each([true, false])('clears a persisted sample with resetProjections=%s', async (resetProjections) => {
        expect(await screen.findByText('a.wav', { exact: true })).toBeInTheDocument();
        const projectedA = trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices[0];
        if (!projectedA) {
            throw new Error('Expected the projected Crumbs device');
        }
        expect(captureOfflineDeviceSetup(projectedA)).toMatchObject({
            kind: 'builtin-crumbs',
            value: { filePath: '/a.wav' },
        });
        const emptyProject = change(clone(root()), (document) => {
            const target = document.tracks.tracks.find((track) => track.id === TRACK)?.devices[0];
            if (!target) {
                throw new Error('Expected the replacement Crumbs device');
            }
            target.deviceState = { version: 1, data: { mode: 'quick', activeSample: null } };
        });
        await act(async () => {
            replaceCrdtDoc({ id: 'root', doc: emptyProject });
            projectCrdtToStores({ resetProjections });
        });
        const panelShowsA = screen.queryByText('a.wav', { exact: true }) !== null;
        const projectedB = trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices[0];
        if (!projectedB) {
            throw new Error('Expected the replacement Crumbs device');
        }
        const capturedB = captureOfflineDeviceSetup(projectedB);
        if (capturedB.kind !== 'builtin-crumbs') {
            throw new Error('Expected Crumbs offline capture');
        }
        const capturedPath = capturedB.value?.filePath ?? null;
        await act(async () => {
            fireEvent.click(
                within(screen.getByRole('tablist', { name: 'Sampler mode' })).getByRole('tab', { name: 'Slice' })
            );
            flushAutomergeStorageWrites();
        });
        await waitFor(() => expect(rawDevice().deviceState).toMatchObject({ data: { mode: 'slice' } }));
        const state = rawDevice().deviceState;
        expect({ panelShowsA, capturedPath, state }).toMatchObject({
            panelShowsA: false,
            capturedPath: null,
            state: { data: { mode: 'slice', activeSample: null } },
        });
    });
});
