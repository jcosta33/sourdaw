import { setImmediate as drainEventLoop } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const desktopInvokeMock = vi.hoisted(() =>
    vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>()
);
const desktopListenMock = vi.hoisted(() =>
    vi.fn<(event: string, handler: (envelope: { event: string; payload: unknown }) => void) => Promise<() => void>>()
);

function deferred<T>(): {
    promise: Promise<T>;
    reject: (reason: unknown) => void;
    resolve: (value: T) => void;
} {
    let resolveDeferred!: (value: T) => void;
    let rejectDeferred!: (reason: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, reject: rejectDeferred, resolve: resolveDeferred };
}

vi.mock('#/utils/desktopBridge', () => ({
    desktopInvoke: desktopInvokeMock,
    desktopListen: desktopListenMock,
    isDesktopRuntime: () => typeof window !== 'undefined' && 'sourdaw' in window,
}));

const NATIVE_STORAGE_KEY = 'sourdaw:midi:selectedInputId:native';
const originalSourdaw = Object.getOwnPropertyDescriptor(window, 'sourdaw');

function setDesktopMarker(present: boolean): void {
    if (present) {
        Object.defineProperty(window, 'sourdaw', { configurable: true, value: {} });
    } else {
        Reflect.deleteProperty(window, 'sourdaw');
    }
}

type DesktopEventEnvelope = { event: string; payload: unknown };
type DesktopEventHandler = (envelope: DesktopEventEnvelope) => void;

type Harness = {
    destroyWebMidi: typeof import('../destroyWebMidi').destroyWebMidi;
    getState: typeof import('../../getState').getState;
    initWebMidi: typeof import('../initWebMidi').initWebMidi;
    selectMidiInput: typeof import('../selectMidiInput').selectMidiInput;
    selectMidiInputNative: typeof import('../selectMidiInputNative').selectMidiInputNative;
    setNativeMode: typeof import('../../setNativeMode').setNativeMode;
    setState: typeof import('../../setState').setState;
    webMidiRuntime: typeof import('../../state').webMidiRuntime;
    webMidiStore: typeof import('../../../../stores/webMidiStore').webMidiStore;
    loggerWarnSpy: ReturnType<typeof vi.spyOn>;
    notificationEmitMock: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

async function loadHarness(): Promise<Harness> {
    const [
        { destroyWebMidi },
        { getState },
        { initWebMidi },
        { selectMidiInput },
        { selectMidiInputNative },
        { setNativeMode },
        { setState },
        { webMidiRuntime },
        { webMidiStore },
        { logger },
        { notifyUser },
        { injectDependencies },
    ] = await Promise.all([
        import('../destroyWebMidi'),
        import('../../getState'),
        import('../initWebMidi'),
        import('../selectMidiInput'),
        import('../selectMidiInputNative'),
        import('../../setNativeMode'),
        import('../../setState'),
        import('../../state'),
        import('../../../../stores/webMidiStore'),
        import('#/infra/logger/appLogger'),
        import('#/utils/Notification/notifyUser'),
        import('#/infra/di/testing/injectDependencies'),
    ]);

    const loggerWarnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const notificationEmitMock = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    injectDependencies(notifyUser, {
        eventBus: {
            emit: notificationEmitMock,
            on: () => () => undefined,
        },
    });

    return {
        destroyWebMidi,
        getState,
        initWebMidi,
        selectMidiInput,
        selectMidiInputNative,
        setNativeMode,
        setState,
        webMidiRuntime,
        webMidiStore,
        loggerWarnSpy,
        notificationEmitMock,
    };
}

function teardownMidi(harness: Harness): void {
    harness.destroyWebMidi({
        getTrackStrip: () => undefined,
        releaseNativeNote: () => {},
    });
}

describe('Native MIDI teardown lifecycle integration', () => {
    let harness: Harness;

    beforeEach(async () => {
        vi.resetModules();
        vi.clearAllMocks();
        vi.stubGlobal('navigator', {});
        setDesktopMarker(true);
        localStorage.removeItem(NATIVE_STORAGE_KEY);
        localStorage.removeItem('sourdaw:midi:selectedInputId');
        desktopInvokeMock.mockResolvedValue([]);
        desktopListenMock.mockResolvedValue(() => {});
        harness = await loadHarness();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        localStorage.removeItem(NATIVE_STORAGE_KEY);
        localStorage.removeItem('sourdaw:midi:selectedInputId');
        if (originalSourdaw) {
            Object.defineProperty(window, 'sourdaw', originalSourdaw);
        } else {
            setDesktopMarker(false);
        }
    });

    describe('1. Native initWebMidi teardown during pending enumeration and ports listener registration', () => {
        it('retires pending list_midi_inputs resolution on teardown without touching store or preference', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-port');
            const listDeferred = deferred<{ index: number; id: string; name: string }[]>();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return listDeferred.promise;
                }
                return Promise.resolve(undefined);
            });

            const onMidiMessage = vi.fn();
            const initPromise = harness.initWebMidi({ onMidiMessage });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            teardownMidi(harness);
            listDeferred.resolve([{ index: 0, id: 'port-1', name: 'Port 1' }]);

            expect(await initPromise).toBe(false);
            expect(desktopListenMock).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({
                inputs: [],
                selectedInputId: null,
                enumerationError: null,
            });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-port');
        });

        it('retires pending list_midi_inputs rejection on teardown without publishing enumerationError', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-port');
            const listDeferred = deferred<never>();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return listDeferred.promise;
                }
                return Promise.resolve(undefined);
            });

            const initPromise = harness.initWebMidi({ onMidiMessage: vi.fn() });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            harness.loggerWarnSpy.mockClear();
            teardownMidi(harness);
            listDeferred.reject(new Error('late enumeration failure'));

            expect(await initPromise).toBe(false);
            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({
                inputs: [],
                selectedInputId: null,
                enumerationError: null,
            });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-port');
        });

        it('unlistens late midi-ports-changed listener, keeps emitted callback inert, and returns false on teardown', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-port');
            const portsListenDeferred = deferred<() => void>();
            const openDeferred = deferred<string>();
            let capturedPortsHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-1', name: 'Port 1' }]);
                }
                if (command === 'open_midi_input') {
                    return openDeferred.promise;
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                    return portsListenDeferred.promise;
                }
                return Promise.resolve(() => {});
            });

            const initPromise = harness.initWebMidi({ onMidiMessage: vi.fn() });
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-ports-changed', expect.any(Function))
            );
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            teardownMidi(harness);
            desktopInvokeMock.mockClear();

            const latePortsUnlisten = vi.fn();
            portsListenDeferred.resolve(latePortsUnlisten);
            openDeferred.resolve('Port 1');

            expect(await initPromise).toBe(false);
            expect(latePortsUnlisten).toHaveBeenCalledOnce();

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await drainEventLoop();

            expect(desktopInvokeMock).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({
                inputs: [],
                selectedInputId: null,
                enumerationError: null,
            });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-port');
        });
    });

    describe('2. Watcher tick (onPortsChangedTick) teardown across async boundaries', () => {
        async function initAndCapturePortsWatcher(
            initialPorts: { index: number; id: string; name: string }[],
            onMidiMessage: () => void
        ): Promise<DesktopEventHandler> {
            let capturedPortsHandler: DesktopEventHandler | undefined;
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve(initialPorts);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve(initialPorts[0]?.name ?? '');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                }
                return Promise.resolve(() => {});
            });

            expect(await harness.initWebMidi({ onMidiMessage })).toBe(true);
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-ports-changed', expect.any(Function))
            );
            if (!capturedPortsHandler) {
                throw new Error('Expected midi-ports-changed handler to be registered');
            }
            return capturedPortsHandler;
        }

        it('retires pending list_midi_inputs resolution on teardown', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-port');
            const onMidiMessage = vi.fn();
            const portsChangedHandler = await initAndCapturePortsWatcher(
                [{ index: 0, id: 'port-a', name: 'Port A' }],
                onMidiMessage
            );

            const listDeferred = deferred<{ index: number; id: string; name: string }[]>();
            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return listDeferred.promise;
                }
                return Promise.resolve(undefined);
            });

            portsChangedHandler({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            teardownMidi(harness);
            desktopInvokeMock.mockClear();
            listDeferred.resolve([{ index: 0, id: 'port-b', name: 'Port B' }]);
            await drainEventLoop();

            expect(desktopInvokeMock).not.toHaveBeenCalled();
            expect(desktopListenMock).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-port');
        });

        it('retires pending list_midi_inputs rejection on teardown without unhandled rejection', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-port');
            const portsChangedHandler = await initAndCapturePortsWatcher(
                [{ index: 0, id: 'port-a', name: 'Port A' }],
                vi.fn()
            );

            const listDeferred = deferred<never>();
            desktopInvokeMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return listDeferred.promise;
                }
                return Promise.resolve(undefined);
            });

            portsChangedHandler({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            harness.loggerWarnSpy.mockClear();
            teardownMidi(harness);
            listDeferred.reject(new Error('watcher enumeration failed'));
            await drainEventLoop();

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-port');
        });

        it.each(['resolve', 'reject'] as const)(
            'retires preferredPort restore on %s when open_midi_input is pending at teardown',
            async (outcome) => {
                localStorage.setItem(NATIVE_STORAGE_KEY, 'pref-id');
                const onMidiMessage = vi.fn();
                const portsChangedHandler = await initAndCapturePortsWatcher(
                    [{ index: 0, id: 'standin', name: 'StandIn' }],
                    onMidiMessage
                );

                const openDeferred = deferred<string>();
                desktopInvokeMock.mockClear();
                desktopListenMock.mockClear();
                desktopInvokeMock.mockImplementation((command) => {
                    if (command === 'list_midi_inputs') {
                        return Promise.resolve([
                            { index: 0, id: 'standin', name: 'StandIn' },
                            { index: 1, id: 'pref-id', name: 'Preferred' },
                        ]);
                    }
                    if (command === 'open_midi_input') {
                        return openDeferred.promise;
                    }
                    return Promise.resolve(undefined);
                });

                portsChangedHandler({ event: 'midi-ports-changed', payload: null });
                await vi.waitFor(() =>
                    expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 1 })
                );

                harness.loggerWarnSpy.mockClear();
                teardownMidi(harness);
                desktopListenMock.mockClear();

                if (outcome === 'resolve') {
                    openDeferred.resolve('Preferred');
                } else {
                    openDeferred.reject(new Error('preferred open failed'));
                }
                await drainEventLoop();

                expect(desktopListenMock).not.toHaveBeenCalledWith('midi-message', expect.any(Function));
                expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
                expect(onMidiMessage).not.toHaveBeenCalled();
                expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
                expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
                expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('pref-id');
            }
        );

        async function setupPreferredRestorePendingMessageListen(onMidiMessage: () => void): Promise<{
            msgListenDeferred: ReturnType<typeof deferred<() => void>>;
            getCapturedMsgHandler: () => DesktopEventHandler | undefined;
        }> {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'pref-id');
            const portsChangedHandler = await initAndCapturePortsWatcher(
                [{ index: 0, id: 'standin', name: 'StandIn' }],
                onMidiMessage
            );

            const msgListenDeferred = deferred<() => void>();
            let capturedMsgHandler: DesktopEventHandler | undefined;
            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'standin', name: 'StandIn' },
                        { index: 1, id: 'pref-id', name: 'Preferred' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Preferred');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    capturedMsgHandler = handler;
                    return msgListenDeferred.promise;
                }
                return Promise.resolve(() => {});
            });

            portsChangedHandler({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-message', expect.any(Function))
            );

            harness.loggerWarnSpy.mockClear();
            teardownMidi(harness);

            return {
                msgListenDeferred,
                getCapturedMsgHandler: () => capturedMsgHandler,
            };
        }

        it('retires preferredPort restore on resolve when desktopListen(midi-message) is pending at teardown', async () => {
            const onMidiMessage = vi.fn();
            const { msgListenDeferred, getCapturedMsgHandler } =
                await setupPreferredRestorePendingMessageListen(onMidiMessage);

            const lateUnlisten = vi.fn();
            msgListenDeferred.resolve(lateUnlisten);
            await vi.waitFor(() => expect(lateUnlisten).toHaveBeenCalledOnce());
            getCapturedMsgHandler()?.({ event: 'midi-message', payload: { data: [144, 60, 127] } });

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('pref-id');
        });

        it('retires preferredPort restore on reject when desktopListen(midi-message) is pending at teardown', async () => {
            const onMidiMessage = vi.fn();
            const { msgListenDeferred } = await setupPreferredRestorePendingMessageListen(onMidiMessage);

            msgListenDeferred.reject(new Error('midi-message listen failed'));
            await drainEventLoop();

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('pref-id');
        });

        it.each(['resolve', 'reject'] as const)(
            'retires standIn path on %s when open_midi_input is pending at teardown',
            async (outcome) => {
                localStorage.setItem(NATIVE_STORAGE_KEY, 'missing-pref');
                const onMidiMessage = vi.fn();
                const portsChangedHandler = await initAndCapturePortsWatcher(
                    [{ index: 0, id: 'port-a', name: 'Port A' }],
                    onMidiMessage
                );

                const openDeferred = deferred<string>();
                desktopInvokeMock.mockClear();
                desktopListenMock.mockClear();
                desktopInvokeMock.mockImplementation((command) => {
                    if (command === 'list_midi_inputs') {
                        return Promise.resolve([{ index: 0, id: 'port-b', name: 'Port B' }]);
                    }
                    if (command === 'open_midi_input') {
                        return openDeferred.promise;
                    }
                    return Promise.resolve(undefined);
                });

                portsChangedHandler({ event: 'midi-ports-changed', payload: null });
                await vi.waitFor(() =>
                    expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 })
                );

                harness.loggerWarnSpy.mockClear();
                teardownMidi(harness);
                desktopListenMock.mockClear();

                if (outcome === 'resolve') {
                    openDeferred.resolve('Port B');
                } else {
                    openDeferred.reject(new Error('stand-in open failed'));
                }
                await drainEventLoop();

                expect(desktopListenMock).not.toHaveBeenCalledWith('midi-message', expect.any(Function));
                expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
                expect(onMidiMessage).not.toHaveBeenCalled();
                expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
                expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
                expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('missing-pref');
            }
        );

        async function setupStandInPendingMessageListen(onMidiMessage: () => void): Promise<{
            msgListenDeferred: ReturnType<typeof deferred<() => void>>;
            getCapturedMsgHandler: () => DesktopEventHandler | undefined;
        }> {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'missing-pref');
            const portsChangedHandler = await initAndCapturePortsWatcher(
                [{ index: 0, id: 'port-a', name: 'Port A' }],
                onMidiMessage
            );

            const msgListenDeferred = deferred<() => void>();
            let capturedMsgHandler: DesktopEventHandler | undefined;
            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-b', name: 'Port B' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port B');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    capturedMsgHandler = handler;
                    return msgListenDeferred.promise;
                }
                return Promise.resolve(() => {});
            });

            portsChangedHandler({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-message', expect.any(Function))
            );

            harness.loggerWarnSpy.mockClear();
            teardownMidi(harness);

            return {
                msgListenDeferred,
                getCapturedMsgHandler: () => capturedMsgHandler,
            };
        }

        it('retires standIn path on resolve when desktopListen(midi-message) is pending at teardown', async () => {
            const onMidiMessage = vi.fn();
            const { msgListenDeferred, getCapturedMsgHandler } = await setupStandInPendingMessageListen(onMidiMessage);

            const lateUnlisten = vi.fn();
            msgListenDeferred.resolve(lateUnlisten);
            await vi.waitFor(() => expect(lateUnlisten).toHaveBeenCalledOnce());
            getCapturedMsgHandler()?.({ event: 'midi-message', payload: { data: [144, 62, 127] } });

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('missing-pref');
        });

        it('retires standIn path on reject when desktopListen(midi-message) is pending at teardown', async () => {
            const onMidiMessage = vi.fn();
            const { msgListenDeferred } = await setupStandInPendingMessageListen(onMidiMessage);

            msgListenDeferred.reject(new Error('stand-in listen failed'));
            await drainEventLoop();

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('missing-pref');
        });
    });

    describe('3. Explicit selectMidiInput native teardown & overlapping calls', () => {
        async function initNativeSession(): Promise<void> {
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'saved-device', name: 'Saved Device' },
                        { index: 1, id: 'other-device', name: 'Other Device' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Saved Device');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockResolvedValue(() => {});
            expect(await harness.initWebMidi({ onMidiMessage: vi.fn() })).toBe(true);
            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();
        }

        it.each(['found', 'missing', 'reject'] as const)(
            'retires selectMidiInput on %s list_midi_inputs settlement after teardown without notifyUser or store mutation',
            async (outcome) => {
                localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-device');
                await initNativeSession();

                const listDeferred = deferred<{ index: number; id: string; name: string }[]>();
                desktopInvokeMock.mockImplementation((command) => {
                    if (command === 'list_midi_inputs') {
                        return listDeferred.promise;
                    }
                    return Promise.resolve(undefined);
                });

                const onMidiMessage = vi.fn();
                harness.selectMidiInput({ deviceId: 'other-device', onMidiMessage });
                await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

                harness.loggerWarnSpy.mockClear();
                teardownMidi(harness);
                desktopInvokeMock.mockClear();
                desktopListenMock.mockClear();
                harness.notificationEmitMock.mockClear();

                if (outcome === 'found') {
                    listDeferred.resolve([{ index: 1, id: 'other-device', name: 'Other Device' }]);
                } else if (outcome === 'missing') {
                    listDeferred.resolve([]);
                } else {
                    listDeferred.reject(new Error('list failed'));
                }
                await drainEventLoop();

                expect(desktopInvokeMock).not.toHaveBeenCalledWith('open_midi_input', expect.anything());
                expect(desktopListenMock).not.toHaveBeenCalled();
                expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
                expect(harness.notificationEmitMock).not.toHaveBeenCalled();
                expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
                expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-device');
            }
        );

        it.each(['resolve', 'reject'] as const)(
            'retires selectMidiInput on %s open_midi_input settlement after teardown',
            async (outcome) => {
                localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-device');
                await initNativeSession();

                const openDeferred = deferred<string>();
                desktopInvokeMock.mockImplementation((command) => {
                    if (command === 'list_midi_inputs') {
                        return Promise.resolve([
                            { index: 0, id: 'saved-device', name: 'Saved Device' },
                            { index: 1, id: 'other-device', name: 'Other Device' },
                        ]);
                    }
                    if (command === 'open_midi_input') {
                        return openDeferred.promise;
                    }
                    return Promise.resolve(undefined);
                });

                const onMidiMessage = vi.fn();
                harness.selectMidiInput({ deviceId: 'other-device', onMidiMessage });
                await vi.waitFor(() =>
                    expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 1 })
                );

                harness.loggerWarnSpy.mockClear();
                teardownMidi(harness);
                desktopListenMock.mockClear();
                harness.notificationEmitMock.mockClear();

                if (outcome === 'resolve') {
                    openDeferred.resolve('Other Device');
                } else {
                    openDeferred.reject(new Error('open failed'));
                }
                await drainEventLoop();

                expect(desktopListenMock).not.toHaveBeenCalledWith('midi-message', expect.any(Function));
                expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
                expect(harness.notificationEmitMock).not.toHaveBeenCalled();
                expect(onMidiMessage).not.toHaveBeenCalled();
                expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
                expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-device');
            }
        );

        async function setupSelectMidiInputPendingMessageListen(onMidiMessage: () => void): Promise<{
            msgListenDeferred: ReturnType<typeof deferred<() => void>>;
            getCapturedMsgHandler: () => DesktopEventHandler | undefined;
        }> {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'saved-device');
            await initNativeSession();

            const msgListenDeferred = deferred<() => void>();
            let capturedMsgHandler: DesktopEventHandler | undefined;
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'saved-device', name: 'Saved Device' },
                        { index: 1, id: 'other-device', name: 'Other Device' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Other Device');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    capturedMsgHandler = handler;
                    return msgListenDeferred.promise;
                }
                return Promise.resolve(() => {});
            });

            harness.selectMidiInput({ deviceId: 'other-device', onMidiMessage });
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-message', expect.any(Function))
            );

            harness.loggerWarnSpy.mockClear();
            teardownMidi(harness);
            harness.notificationEmitMock.mockClear();

            return {
                msgListenDeferred,
                getCapturedMsgHandler: () => capturedMsgHandler,
            };
        }

        it('retires selectMidiInput on resolve desktopListen(midi-message) settlement after teardown', async () => {
            const onMidiMessage = vi.fn();
            const { msgListenDeferred, getCapturedMsgHandler } =
                await setupSelectMidiInputPendingMessageListen(onMidiMessage);

            const lateUnlisten = vi.fn();
            msgListenDeferred.resolve(lateUnlisten);
            await vi.waitFor(() => expect(lateUnlisten).toHaveBeenCalledOnce());
            getCapturedMsgHandler()?.({ event: 'midi-message', payload: { data: [144, 64, 127] } });

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(harness.notificationEmitMock).not.toHaveBeenCalled();
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-device');
        });

        it('retires selectMidiInput on reject desktopListen(midi-message) settlement after teardown', async () => {
            const onMidiMessage = vi.fn();
            const { msgListenDeferred } = await setupSelectMidiInputPendingMessageListen(onMidiMessage);

            msgListenDeferred.reject(new Error('listen failed'));
            await drainEventLoop();

            expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            expect(harness.notificationEmitMock).not.toHaveBeenCalled();
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('saved-device');
        });

        it('prevents an overlapping earlier selectMidiInput call from overwriting a completed newer selection', async () => {
            await initNativeSession();

            const listADeferred = deferred<{ index: number; id: string; name: string }[]>();
            let listCall = 0;
            let activeMsgHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    listCall += 1;
                    if (listCall === 1) {
                        return listADeferred.promise;
                    }
                    return Promise.resolve([
                        { index: 0, id: 'device-a', name: 'Device A' },
                        { index: 1, id: 'device-b', name: 'Device B' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Device B');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    activeMsgHandler = handler;
                }
                return Promise.resolve(() => {});
            });

            const cbA = vi.fn();
            const cbB = vi.fn();
            harness.selectMidiInput({ deviceId: 'device-a', onMidiMessage: cbA });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            harness.selectMidiInput({ deviceId: 'device-b', onMidiMessage: cbB });
            await vi.waitFor(() => expect(harness.webMidiStore.value?.selectedInputId).toBe('device-b'));
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('device-b');

            desktopInvokeMock.mockClear();
            harness.notificationEmitMock.mockClear();

            listADeferred.resolve([{ index: 0, id: 'device-a', name: 'Device A' }]);
            await drainEventLoop();

            expect(desktopInvokeMock).not.toHaveBeenCalledWith('open_midi_input', expect.anything());
            expect(harness.notificationEmitMock).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value?.selectedInputId).toBe('device-b');
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('device-b');

            activeMsgHandler?.({ event: 'midi-message', payload: { data: [144, 67, 100] } });
            expect(cbA).not.toHaveBeenCalled();
            expect(cbB).toHaveBeenCalledOnce();
        });
    });

    describe('4. Controlled backend connection-slot oracle', () => {
        it('no-successor case: does not subscribe or issue blind close_midi_input when open_midi_input settles after destroy', async () => {
            const slot: { activePort: number | null; closeCount: number; openedPorts: number[] } = {
                activePort: null,
                closeCount: 0,
                openedPorts: [],
            };
            const openDeferred = deferred<string>();
            harness.setNativeMode(true);

            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'open_midi_input') {
                    const portIndex = Number(args?.portIndex);
                    slot.openedPorts.push(portIndex);
                    slot.activePort = portIndex;
                    return openDeferred.promise;
                }
                if (command === 'close_midi_input') {
                    slot.closeCount += 1;
                    slot.activePort = null;
                    return Promise.resolve(undefined);
                }
                return Promise.resolve(undefined);
            });

            const onMidiMessage = vi.fn();
            const selectPromise = harness.selectMidiInputNative({
                portIndex: 0,
                portName: 'OldPort',
                onMidiMessage,
            });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            teardownMidi(harness);
            expect(slot.closeCount).toBe(1);
            expect(slot.activePort).toBeNull();

            openDeferred.resolve('OldPort');
            await selectPromise;

            expect(desktopListenMock).not.toHaveBeenCalled();
            expect(slot.closeCount).toBe(1);
            expect(onMidiMessage).not.toHaveBeenCalled();
        });

        it('no-successor case: immediately unlistens midi-message and keeps callback inert when desktopListen settles after destroy', async () => {
            const slot: { activePort: number | null; closeCount: number; openedPorts: number[] } = {
                activePort: null,
                closeCount: 0,
                openedPorts: [],
            };
            const listenDeferred = deferred<() => void>();
            let capturedHandler: DesktopEventHandler | undefined;
            harness.setNativeMode(true);

            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'open_midi_input') {
                    const portIndex = Number(args?.portIndex);
                    slot.openedPorts.push(portIndex);
                    slot.activePort = portIndex;
                    return Promise.resolve('OldPort');
                }
                if (command === 'close_midi_input') {
                    slot.closeCount += 1;
                    slot.activePort = null;
                    return Promise.resolve(undefined);
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    capturedHandler = handler;
                    return listenDeferred.promise;
                }
                return Promise.resolve(() => {});
            });

            const onMidiMessage = vi.fn();
            const selectPromise = harness.selectMidiInputNative({
                portIndex: 0,
                portName: 'OldPort',
                onMidiMessage,
            });
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-message', expect.any(Function))
            );

            teardownMidi(harness);
            expect(slot.closeCount).toBe(1);

            const lateUnlisten = vi.fn();
            listenDeferred.resolve(lateUnlisten);
            await selectPromise;

            expect(lateUnlisten).toHaveBeenCalledOnce();
            expect(slot.closeCount).toBe(1);
            capturedHandler?.({ event: 'midi-message', payload: { data: [144, 60, 127] } });
            expect(onMidiMessage).not.toHaveBeenCalled();
        });

        it('successor preservation case: stale open_midi_input settling after destroy + successor open preserves successor slot and selection', async () => {
            const slot: { activePort: number | null; closeCount: number; openedPorts: number[] } = {
                activePort: null,
                closeCount: 0,
                openedPorts: [],
            };
            const oldOpenDeferred = deferred<string>();
            const initUnlisten = vi.fn();
            const successorUnlisten = vi.fn();
            let successorMsgHandler: DesktopEventHandler | undefined;
            let msgListenCount = 0;

            harness.setNativeMode(true);
            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 1, id: 'new-port', name: 'NewPort' }]);
                }
                if (command === 'open_midi_input') {
                    const portIndex = Number(args?.portIndex);
                    slot.openedPorts.push(portIndex);
                    slot.activePort = portIndex;
                    if (portIndex === 0) {
                        return oldOpenDeferred.promise;
                    }
                    return Promise.resolve('NewPort');
                }
                if (command === 'close_midi_input') {
                    slot.closeCount += 1;
                    slot.activePort = null;
                    return Promise.resolve(undefined);
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    msgListenCount += 1;
                    successorMsgHandler = handler;
                    return Promise.resolve(msgListenCount === 1 ? initUnlisten : successorUnlisten);
                }
                return Promise.resolve(() => {});
            });

            const oldOnMidiMessage = vi.fn();
            const oldSelectPromise = harness.selectMidiInputNative({
                portIndex: 0,
                portName: 'OldPort',
                onMidiMessage: oldOnMidiMessage,
            });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            teardownMidi(harness);

            const successorOnMidiMessage = vi.fn();
            expect(await harness.initWebMidi({ onMidiMessage: successorOnMidiMessage })).toBe(true);
            harness.selectMidiInput({ deviceId: 'new-port', onMidiMessage: successorOnMidiMessage });
            await vi.waitFor(() => expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('new-port'));

            const closeCountBeforeStaleResolve = slot.closeCount;
            expect(slot.activePort).toBe(1);

            oldOpenDeferred.resolve('OldPort');
            await oldSelectPromise;

            expect(slot.activePort).toBe(1);
            expect(slot.closeCount).toBe(closeCountBeforeStaleResolve);
            expect(successorUnlisten).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value?.selectedInputId).toBe('new-port');
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('new-port');

            successorMsgHandler?.({ event: 'midi-message', payload: { data: [144, 72, 110] } });
            expect(successorOnMidiMessage).toHaveBeenCalledOnce();
            expect(oldOnMidiMessage).not.toHaveBeenCalled();
        });

        it('successor preservation case: stale desktopListen(midi-message) settling after destroy + successor preserves successor listener and slot', async () => {
            const slot: { activePort: number | null; closeCount: number; openedPorts: number[] } = {
                activePort: null,
                closeCount: 0,
                openedPorts: [],
            };
            const oldListenDeferred = deferred<() => void>();
            const oldUnlisten = vi.fn();
            const initUnlisten = vi.fn();
            const successorUnlisten = vi.fn();
            let oldMsgHandler: DesktopEventHandler | undefined;
            let successorMsgHandler: DesktopEventHandler | undefined;
            let msgListenCount = 0;

            harness.setNativeMode(true);
            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 1, id: 'new-port', name: 'NewPort' }]);
                }
                if (command === 'open_midi_input') {
                    const portIndex = Number(args?.portIndex);
                    slot.openedPorts.push(portIndex);
                    slot.activePort = portIndex;
                    return Promise.resolve(portIndex === 0 ? 'OldPort' : 'NewPort');
                }
                if (command === 'close_midi_input') {
                    slot.closeCount += 1;
                    slot.activePort = null;
                    return Promise.resolve(undefined);
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    msgListenCount += 1;
                    if (msgListenCount === 1) {
                        oldMsgHandler = handler;
                        return oldListenDeferred.promise;
                    }
                    successorMsgHandler = handler;
                    return Promise.resolve(msgListenCount === 2 ? initUnlisten : successorUnlisten);
                }
                return Promise.resolve(() => {});
            });

            const oldOnMidiMessage = vi.fn();
            const oldSelectPromise = harness.selectMidiInputNative({
                portIndex: 0,
                portName: 'OldPort',
                onMidiMessage: oldOnMidiMessage,
            });
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-message', expect.any(Function))
            );

            teardownMidi(harness);

            const successorOnMidiMessage = vi.fn();
            expect(await harness.initWebMidi({ onMidiMessage: successorOnMidiMessage })).toBe(true);
            harness.selectMidiInput({ deviceId: 'new-port', onMidiMessage: successorOnMidiMessage });
            await vi.waitFor(() => expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('new-port'));

            const closeCountBeforeStaleResolve = slot.closeCount;
            oldListenDeferred.resolve(oldUnlisten);
            await oldSelectPromise;

            expect(oldUnlisten).toHaveBeenCalledOnce();
            expect(successorUnlisten).not.toHaveBeenCalled();
            expect(slot.activePort).toBe(1);
            expect(slot.closeCount).toBe(closeCountBeforeStaleResolve);
            expect(harness.webMidiStore.value?.selectedInputId).toBe('new-port');
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('new-port');

            oldMsgHandler?.({ event: 'midi-message', payload: { data: [144, 60, 100] } });
            expect(oldOnMidiMessage).not.toHaveBeenCalled();

            successorMsgHandler?.({ event: 'midi-message', payload: { data: [144, 65, 100] } });
            expect(successorOnMidiMessage).toHaveBeenCalledOnce();
        });
    });

    describe('5. Teardown when getNativeMode() is false', () => {
        it('retires portsChangedUnlisten and pending native generations even when getNativeMode() is false', async () => {
            const portsUnlisten = vi.fn();
            let capturedPortsHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([]);
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                    return Promise.resolve(portsUnlisten);
                }
                return Promise.resolve(() => {});
            });

            expect(await harness.initWebMidi({ onMidiMessage: vi.fn() })).toBe(true);
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-ports-changed', expect.any(Function))
            );

            // Start an explicit selectMidiInput and direct selectMidiInputNative before nativeMode flips false
            const selectListDeferred = deferred<{ index: number; id: string; name: string }[]>();
            const nativeOpenDeferred = deferred<string>();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return selectListDeferred.promise;
                }
                if (command === 'open_midi_input') {
                    return nativeOpenDeferred.promise;
                }
                return Promise.resolve(undefined);
            });

            harness.selectMidiInput({ deviceId: 'dev-1', onMidiMessage: vi.fn() });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            const nativeSelectPromise = harness.selectMidiInputNative({
                portIndex: 0,
                portName: 'Dev 1',
                onMidiMessage: vi.fn(),
            });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            harness.setNativeMode(false);
            teardownMidi(harness);

            expect(portsUnlisten).toHaveBeenCalledOnce();

            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();
            harness.notificationEmitMock.mockClear();

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            selectListDeferred.resolve([{ index: 0, id: 'dev-1', name: 'Dev 1' }]);
            nativeOpenDeferred.resolve('Dev 1');
            await nativeSelectPromise;
            await drainEventLoop();

            expect(desktopInvokeMock).not.toHaveBeenCalled();
            expect(desktopListenMock).not.toHaveBeenCalled();
            expect(harness.notificationEmitMock).not.toHaveBeenCalled();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
        });

        it('unlistens and clears an installed nativeEventUnlisten when destroyWebMidi runs with getNativeMode() false', async () => {
            const msgUnlisten = vi.fn();
            const portsUnlisten = vi.fn();
            let capturedMsgHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-1', name: 'Port 1' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port 1');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    return Promise.resolve(portsUnlisten);
                }
                if (event === 'midi-message') {
                    capturedMsgHandler = handler;
                    return Promise.resolve(msgUnlisten);
                }
                return Promise.resolve(() => {});
            });

            const onMidiMessage = vi.fn();
            expect(await harness.initWebMidi({ onMidiMessage })).toBe(true);
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(msgUnlisten));

            harness.setNativeMode(false);
            teardownMidi(harness);

            expect(msgUnlisten).toHaveBeenCalledOnce();
            expect(portsUnlisten).toHaveBeenCalledOnce();
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBeNull();

            capturedMsgHandler?.({ event: 'midi-message', payload: { data: [144, 60, 127] } });
            expect(onMidiMessage).not.toHaveBeenCalled();
        });

        it('unlistens and clears an installed nativeEventUnlisten on re-entrant initWebMidi returning 0 ports', async () => {
            const firstMsgUnlisten = vi.fn();
            let capturedFirstMsgHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-1', name: 'Port 1' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port 1');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    capturedFirstMsgHandler = handler;
                    return Promise.resolve(firstMsgUnlisten);
                }
                return Promise.resolve(() => {});
            });

            const firstOnMidiMessage = vi.fn();
            expect(await harness.initWebMidi({ onMidiMessage: firstOnMidiMessage })).toBe(true);
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(firstMsgUnlisten));

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([]);
                }
                return Promise.resolve(undefined);
            });

            expect(await harness.initWebMidi({ onMidiMessage: vi.fn() })).toBe(true);

            expect(firstMsgUnlisten).toHaveBeenCalledOnce();
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBeNull();

            capturedFirstMsgHandler?.({ event: 'midi-message', payload: { data: [144, 60, 127] } });
            expect(firstOnMidiMessage).not.toHaveBeenCalled();
        });
    });

    describe('6. Overlapping explicit selectMidiInput vs watcher tick and initWebMidi', () => {
        it('does not let a superseded onPortsChangedTick overwrite an explicit selectMidiInput that completed first', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'pref-id');
            let capturedPortsHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'standin', name: 'StandIn' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('StandIn');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                }
                return Promise.resolve(() => {});
            });

            expect(await harness.initWebMidi({ onMidiMessage: vi.fn() })).toBe(true);
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-ports-changed', expect.any(Function))
            );

            const tickOpenDeferred = deferred<string>();
            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'standin', name: 'StandIn' },
                        { index: 1, id: 'pref-id', name: 'Preferred' },
                        { index: 2, id: 'other-id', name: 'Other' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    if (args?.portIndex === 1) {
                        return tickOpenDeferred.promise;
                    }
                    return Promise.resolve('Other');
                }
                return Promise.resolve(undefined);
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 1 }));

            const otherOnMidiMessage = vi.fn();
            harness.selectMidiInput({ deviceId: 'other-id', onMidiMessage: otherOnMidiMessage });
            await vi.waitFor(() => expect(harness.webMidiStore.value?.selectedInputId).toBe('other-id'));
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('other-id');

            tickOpenDeferred.resolve('Preferred');
            await drainEventLoop();

            expect(harness.webMidiStore.value?.selectedInputId).toBe('other-id');
            expect(harness.getState().selectedInputId).toBe('other-id');
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('other-id');
        });

        it('does not let a superseded initWebMidi overwrite an explicit selectMidiInput that completed first', async () => {
            const initOpenDeferred = deferred<string>();

            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'port-a', name: 'Port A' },
                        { index: 1, id: 'port-b', name: 'Port B' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    if (args?.portIndex === 0) {
                        return initOpenDeferred.promise;
                    }
                    return Promise.resolve('Port B');
                }
                return Promise.resolve(undefined);
            });

            const initPromise = harness.initWebMidi({ onMidiMessage: vi.fn() });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            harness.selectMidiInput({ deviceId: 'port-b', onMidiMessage: vi.fn() });
            await vi.waitFor(() => expect(harness.webMidiStore.value?.selectedInputId).toBe('port-b'));
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('port-b');

            initOpenDeferred.resolve('Port A');
            expect(await initPromise).toBe(true);

            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-b');
            expect(harness.getState().selectedInputId).toBe('port-b');
            expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('port-b');
        });

        it.each(['resolve', 'reject'] as const)(
            'does not let a superseded selectMidiInput (%s) overwrite or warn after onPortsChangedTick restores preferredPort',
            async (outcome) => {
                localStorage.setItem(NATIVE_STORAGE_KEY, 'pref-id');
                let capturedPortsHandler: DesktopEventHandler | undefined;

                desktopInvokeMock.mockImplementation((command) => {
                    if (command === 'list_midi_inputs') {
                        return Promise.resolve([
                            { index: 0, id: 'standin', name: 'StandIn' },
                            { index: 1, id: 'other-id', name: 'Other' },
                        ]);
                    }
                    if (command === 'open_midi_input') {
                        return Promise.resolve('StandIn');
                    }
                    return Promise.resolve(undefined);
                });
                desktopListenMock.mockImplementation((event, handler) => {
                    if (event === 'midi-ports-changed') {
                        capturedPortsHandler = handler;
                    }
                    return Promise.resolve(() => {});
                });

                expect(await harness.initWebMidi({ onMidiMessage: vi.fn() })).toBe(true);
                await vi.waitFor(() =>
                    expect(desktopListenMock).toHaveBeenCalledWith('midi-ports-changed', expect.any(Function))
                );

                const staleSelectOpenDeferred = deferred<string>();
                desktopInvokeMock.mockImplementation((command, args) => {
                    if (command === 'list_midi_inputs') {
                        return Promise.resolve([
                            { index: 0, id: 'standin', name: 'StandIn' },
                            { index: 1, id: 'other-id', name: 'Other' },
                        ]);
                    }
                    if (command === 'open_midi_input') {
                        if (args?.portIndex === 1) {
                            return staleSelectOpenDeferred.promise;
                        }
                    }
                    return Promise.resolve(undefined);
                });

                harness.selectMidiInput({ deviceId: 'other-id', onMidiMessage: vi.fn() });
                await vi.waitFor(() =>
                    expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 1 })
                );

                desktopInvokeMock.mockImplementation((command) => {
                    if (command === 'list_midi_inputs') {
                        return Promise.resolve([
                            { index: 0, id: 'standin', name: 'StandIn' },
                            { index: 1, id: 'other-id', name: 'Other' },
                            { index: 2, id: 'pref-id', name: 'Preferred' },
                        ]);
                    }
                    if (command === 'open_midi_input') {
                        return Promise.resolve('Preferred');
                    }
                    return Promise.resolve(undefined);
                });

                capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
                await vi.waitFor(() => expect(harness.webMidiStore.value?.selectedInputId).toBe('pref-id'));

                harness.notificationEmitMock.mockClear();
                harness.loggerWarnSpy.mockClear();

                if (outcome === 'resolve') {
                    staleSelectOpenDeferred.resolve('Other');
                } else {
                    staleSelectOpenDeferred.reject(new Error('MIDI input open was superseded before completion'));
                }
                await drainEventLoop();

                expect(harness.webMidiStore.value?.selectedInputId).toBe('pref-id');
                expect(harness.getState().selectedInputId).toBe('pref-id');
                expect(localStorage.getItem(NATIVE_STORAGE_KEY)).toBe('pref-id');
                expect(harness.notificationEmitMock).not.toHaveBeenCalled();
                expect(harness.loggerWarnSpy).not.toHaveBeenCalled();
            }
        );

        it('does not open preferredPort when a store subscriber synchronously destroys MIDI during onPortsChangedTick inputs publish', async () => {
            localStorage.setItem(NATIVE_STORAGE_KEY, 'pref-id');
            let capturedPortsHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'standin', name: 'StandIn' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('StandIn');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                }
                return Promise.resolve(() => {});
            });

            expect(await harness.initWebMidi({ onMidiMessage: vi.fn() })).toBe(true);
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-ports-changed', expect.any(Function))
            );

            desktopInvokeMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'standin', name: 'StandIn' },
                        { index: 1, id: 'pref-id', name: 'Preferred' },
                    ]);
                }
                return Promise.resolve(undefined);
            });

            const unsubscribe = harness.webMidiStore.subscribe(() => {
                if (harness.webMidiStore.value?.inputs.some((input) => input.id === 'pref-id')) {
                    unsubscribe();
                    teardownMidi(harness);
                }
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));
            await drainEventLoop();

            expect(desktopInvokeMock).not.toHaveBeenCalledWith('open_midi_input', expect.anything());
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
        });

        async function setupWatcherZeroPortRace(
            onMidiMessage: () => void,
            pendingBoundary: 'open_midi_input' | 'desktopListen'
        ): Promise<{
            tick1OpenDeferred: ReturnType<typeof deferred<string>>;
            tick1ListenDeferred: ReturnType<typeof deferred<() => void>>;
            getCapturedPortsHandler: () => DesktopEventHandler | undefined;
            getTick1MsgHandler: () => DesktopEventHandler | undefined;
        }> {
            let capturedPortsHandler: DesktopEventHandler | undefined;
            const initUnlisten = vi.fn();

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-a', name: 'Port A' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port A');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                    return Promise.resolve(() => {});
                }
                return Promise.resolve(initUnlisten);
            });

            expect(await harness.initWebMidi({ onMidiMessage })).toBe(true);
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(initUnlisten));

            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();

            const tick1OpenDeferred = deferred<string>();
            const tick1ListenDeferred = deferred<() => void>();
            let tick1MsgHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-b', name: 'Port B' }]);
                }
                if (command === 'open_midi_input') {
                    if (pendingBoundary === 'open_midi_input') {
                        return tick1OpenDeferred.promise;
                    }
                    return Promise.resolve('Port B');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    tick1MsgHandler = handler;
                    return tick1ListenDeferred.promise;
                }
                return Promise.resolve(() => {});
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });

            return {
                tick1OpenDeferred,
                tick1ListenDeferred,
                getCapturedPortsHandler: () => capturedPortsHandler,
                getTick1MsgHandler: () => tick1MsgHandler,
            };
        }

        async function triggerZeroPortTickAndAssertCleared(
            capturedPortsHandler: DesktopEventHandler | undefined
        ): Promise<void> {
            desktopListenMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([]);
                }
                return Promise.resolve(undefined);
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(harness.webMidiStore.value?.selectedInputId).toBeNull());
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBeNull();
        }

        it('retires an in-flight watcher open (open_midi_input) when a subsequent tick sees zero ports', async () => {
            const onMidiMessage = vi.fn();
            const { tick1OpenDeferred, getCapturedPortsHandler } = await setupWatcherZeroPortRace(
                onMidiMessage,
                'open_midi_input'
            );
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            await triggerZeroPortTickAndAssertCleared(getCapturedPortsHandler());

            tick1OpenDeferred.resolve('Port B');
            await drainEventLoop();

            expect(desktopListenMock).not.toHaveBeenCalledWith('midi-message', expect.any(Function));
            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBeNull();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
        });

        it('retires an in-flight watcher open (desktopListen) when a subsequent tick sees zero ports', async () => {
            const onMidiMessage = vi.fn();
            const { tick1ListenDeferred, getCapturedPortsHandler, getTick1MsgHandler } = await setupWatcherZeroPortRace(
                onMidiMessage,
                'desktopListen'
            );
            await vi.waitFor(() =>
                expect(desktopListenMock).toHaveBeenCalledWith('midi-message', expect.any(Function))
            );

            await triggerZeroPortTickAndAssertCleared(getCapturedPortsHandler());

            const lateTick1Unlisten = vi.fn();
            tick1ListenDeferred.resolve(lateTick1Unlisten);
            await vi.waitFor(() => expect(lateTick1Unlisten).toHaveBeenCalledOnce());
            getTick1MsgHandler()?.({ event: 'midi-message', payload: { data: [144, 60, 127] } });

            expect(onMidiMessage).not.toHaveBeenCalled();
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBeNull();
            expect(harness.webMidiStore.value).toMatchObject({ inputs: [], selectedInputId: null });
            expect(harness.getState()).toMatchObject({ inputs: [], selectedInputId: null });
        });

        it('re-opens returning port-a and retires an in-flight stand-in tick when port-a returns mid-open', async () => {
            let capturedPortsHandler: DesktopEventHandler | undefined;
            const initUnlisten = vi.fn();
            const tick2Unlisten = vi.fn();

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-a', name: 'Port A' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port A');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                    return Promise.resolve(() => {});
                }
                return Promise.resolve(initUnlisten);
            });

            const onMidiMessage = vi.fn();
            expect(await harness.initWebMidi({ onMidiMessage })).toBe(true);
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(initUnlisten));
            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-a');

            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();

            // Tick 1: port-a disappeared, stand-in port-b starts opening (held at open_midi_input)
            const tick1OpenDeferred = deferred<string>();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-b', name: 'Port B' }]);
                }
                if (command === 'open_midi_input') {
                    return tick1OpenDeferred.promise;
                }
                return Promise.resolve(undefined);
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            // Tick 2: port-a returns while Tick 1 is still awaiting open_midi_input
            let tick2MsgHandler: DesktopEventHandler | undefined;
            desktopListenMock.mockClear();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([
                        { index: 0, id: 'port-a', name: 'Port A' },
                        { index: 1, id: 'port-b', name: 'Port B' },
                    ]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port A');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    tick2MsgHandler = handler;
                    return Promise.resolve(tick2Unlisten);
                }
                return Promise.resolve(() => {});
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(tick2Unlisten));
            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-a');

            // Now Tick 1 settles late — must NOT subscribe, clobber tick2Unlisten, or overwrite state
            desktopListenMock.mockClear();
            tick1OpenDeferred.resolve('Port B');
            await drainEventLoop();

            expect(desktopListenMock).not.toHaveBeenCalledWith('midi-message', expect.any(Function));
            expect(tick2Unlisten).not.toHaveBeenCalled();
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(tick2Unlisten);
            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-a');
            expect(harness.getState().selectedInputId).toBe('port-a');

            tick2MsgHandler?.({ event: 'midi-message', payload: { data: [144, 64, 127] } });
            expect(onMidiMessage).toHaveBeenCalledOnce();
        });

        async function setupTwoTickListRace(onMidiMessage: () => void): Promise<{
            tick1OpenDeferred: ReturnType<typeof deferred<string>>;
            tick2ListDeferred: ReturnType<typeof deferred<{ index: number; id: string; name: string }[]>>;
            portBUnlisten: ReturnType<typeof vi.fn>;
            getPortBMsgHandler: () => DesktopEventHandler | undefined;
        }> {
            let capturedPortsHandler: DesktopEventHandler | undefined;
            const initUnlisten = vi.fn();
            const portBUnlisten = vi.fn();
            let portBMsgHandler: DesktopEventHandler | undefined;

            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-a', name: 'Port A' }]);
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve('Port A');
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-ports-changed') {
                    capturedPortsHandler = handler;
                    return Promise.resolve(() => {});
                }
                return Promise.resolve(initUnlisten);
            });

            expect(await harness.initWebMidi({ onMidiMessage })).toBe(true);
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(initUnlisten));
            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-a');

            desktopInvokeMock.mockClear();
            desktopListenMock.mockClear();

            const tick1OpenDeferred = deferred<string>();
            desktopInvokeMock.mockImplementation((command) => {
                if (command === 'list_midi_inputs') {
                    return Promise.resolve([{ index: 0, id: 'port-b', name: 'Port B' }]);
                }
                if (command === 'open_midi_input') {
                    return tick1OpenDeferred.promise;
                }
                return Promise.resolve(undefined);
            });
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    portBMsgHandler = handler;
                    return Promise.resolve(portBUnlisten);
                }
                return Promise.resolve(() => {});
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('open_midi_input', { portIndex: 0 }));

            const tick2ListDeferred = deferred<{ index: number; id: string; name: string }[]>();
            desktopInvokeMock.mockClear();
            desktopInvokeMock.mockImplementation((command, args) => {
                if (command === 'list_midi_inputs') {
                    return tick2ListDeferred.promise;
                }
                if (command === 'open_midi_input') {
                    return Promise.resolve(args?.portIndex === 0 ? 'Port A' : 'Port B');
                }
                return Promise.resolve(undefined);
            });

            capturedPortsHandler?.({ event: 'midi-ports-changed', payload: null });
            await vi.waitFor(() => expect(desktopInvokeMock).toHaveBeenCalledWith('list_midi_inputs'));

            return {
                tick1OpenDeferred,
                tick2ListDeferred,
                portBUnlisten,
                getPortBMsgHandler: () => portBMsgHandler,
            };
        }

        it('keeps selection and live listener consistent when Tick 1 (resolve) settles while Tick 2 is awaiting list_midi_inputs', async () => {
            const onMidiMessage = vi.fn();
            const { tick1OpenDeferred, tick2ListDeferred, portBUnlisten, getPortBMsgHandler } =
                await setupTwoTickListRace(onMidiMessage);

            tick1OpenDeferred.resolve('Port B');
            await vi.waitFor(() => expect(harness.webMidiStore.value?.selectedInputId).toBe('port-b'));

            tick2ListDeferred.resolve([
                { index: 0, id: 'port-a', name: 'Port A' },
                { index: 1, id: 'port-b', name: 'Port B' },
            ]);
            await drainEventLoop();

            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-b');
            expect(harness.getState().selectedInputId).toBe('port-b');
            expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(portBUnlisten);

            getPortBMsgHandler()?.({ event: 'midi-message', payload: { data: [144, 62, 100] } });
            expect(onMidiMessage).toHaveBeenCalledOnce();
            expect(onMidiMessage.mock.calls[0]?.[0].data).toEqual(new Uint8Array([144, 62, 100]));
        });

        it('keeps selection and live listener consistent when Tick 1 (reject) settles while Tick 2 is awaiting list_midi_inputs', async () => {
            const onMidiMessage = vi.fn();
            const { tick1OpenDeferred, tick2ListDeferred } = await setupTwoTickListRace(onMidiMessage);

            const portAUnlisten = vi.fn();
            let portAMsgHandler: DesktopEventHandler | undefined;
            desktopListenMock.mockImplementation((event, handler) => {
                if (event === 'midi-message') {
                    portAMsgHandler = handler;
                    return Promise.resolve(portAUnlisten);
                }
                return Promise.resolve(() => {});
            });

            tick1OpenDeferred.reject(new Error('port-b open failed'));
            await drainEventLoop();

            tick2ListDeferred.resolve([
                { index: 0, id: 'port-a', name: 'Port A' },
                { index: 1, id: 'port-b', name: 'Port B' },
            ]);
            await vi.waitFor(() => expect(harness.webMidiRuntime.nativeEventUnlisten).toBe(portAUnlisten));

            expect(harness.webMidiStore.value?.selectedInputId).toBe('port-a');
            expect(harness.getState().selectedInputId).toBe('port-a');

            portAMsgHandler?.({ event: 'midi-message', payload: { data: [144, 64, 110] } });
            expect(onMidiMessage).toHaveBeenCalledOnce();
            expect(onMidiMessage.mock.calls[0]?.[0].data).toEqual(new Uint8Array([144, 64, 110]));
        });
    });
});
