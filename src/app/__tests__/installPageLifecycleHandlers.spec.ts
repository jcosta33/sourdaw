import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createStore } from '#/infra/store/createStore';

import { installPageLifecycleHandlers } from '../installPageLifecycleHandlers';

import type { Logger } from '#/infra/logger/types';
import type { LoopSlot, LoopStationState } from '#/modules/SessionLauncher/stores';
import type { TransportState } from '#/modules/Transport/stores';

const mocks = vi.hoisted(() => ({
    cleanupUnusedFreezeFiles: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    destroyWebMidi: vi.fn<() => void>(),
    initWebMidi: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    startWindowVisibilityObservation: vi.fn<() => () => void>(),
    stopWindowVisibilityObservation: vi.fn<() => void>(),
    teardownYeastRuntime: vi.fn<() => void>(),
    isDesktopRuntime: vi.fn<() => boolean>(() => false),
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
    installExternalFileDropGuard: vi.fn<() => () => void>(),
    disposeExternalFileDropGuard: vi.fn<() => void>(),
    registerGlobalErrorHandlers: vi.fn<() => () => void>(),
    disposeGlobalErrorHandlers: vi.fn<() => void>(),
}));

const testStores = vi.hoisted(
    (): {
        crdtAutoSavePendingStore: ReturnType<typeof createStore<boolean>> | undefined;
        recordingStartStore: ReturnType<typeof createStore<boolean>> | undefined;
        transportStore: ReturnType<typeof createStore<Pick<TransportState, 'isRecording'>>> | undefined;
        loopStationStore: ReturnType<typeof createStore<Pick<LoopStationState, 'slots'>>> | undefined;
    } => ({
        crdtAutoSavePendingStore: undefined,
        recordingStartStore: undefined,
        transportStore: undefined,
        loopStationStore: undefined,
    })
);

function getTestStores() {
    if (
        !testStores.crdtAutoSavePendingStore ||
        !testStores.recordingStartStore ||
        !testStores.transportStore ||
        !testStores.loopStationStore
    ) {
        throw new Error('Test stores were not initialized');
    }
    return {
        crdtAutoSavePendingStore: testStores.crdtAutoSavePendingStore,
        recordingStartStore: testStores.recordingStartStore,
        transportStore: testStores.transportStore,
        loopStationStore: testStores.loopStationStore,
    };
}

const createRecordingLoopSlot = (): LoopSlot => ({
    id: 'slot-1',
    trackId: 'track-1',
    row: 0,
    column: 0,
    state: 'recording',
    lengthBeats: 0,
    layers: [],
    loopCount: 0,
    volume: 1,
    quantize: true,
    fadeBeats: 0,
});

vi.mock('#/modules/Arrangement/useCases', () => ({
    cleanupUnusedFreezeFiles: mocks.cleanupUnusedFreezeFiles,
}));

vi.mock('#/modules/CrdtDocument/stores', () => {
    const crdtAutoSavePendingStore = createStore<boolean>({ initialData: false });
    testStores.crdtAutoSavePendingStore = crdtAutoSavePendingStore;
    return { crdtAutoSavePendingStore };
});

vi.mock('#/modules/MIDI/useCases', () => ({
    destroyWebMidi: mocks.destroyWebMidi,
    initWebMidi: mocks.initWebMidi,
}));

vi.mock('#/modules/SessionLauncher/stores', () => {
    const loopStationStore = createStore<Pick<LoopStationState, 'slots'>>({
        initialData: { slots: [] },
    });
    testStores.loopStationStore = loopStationStore;
    return {
        loopStationStore,
        readLoopStationRecordingEngaged: () =>
            loopStationStore.value?.slots.some(
                (slot) =>
                    slot.state === 'waiting' ||
                    slot.state === 'queuedRecord' ||
                    slot.state === 'recording' ||
                    slot.state === 'queuedFinish' ||
                    slot.state === 'finishing' ||
                    slot.state === 'overdubbing'
            ) ?? false,
    };
});

vi.mock('#/modules/Transport/stores', () => {
    const recordingStartStore = createStore<boolean>({ initialData: false });
    const transportStore = createStore<Pick<TransportState, 'isRecording'>>({
        initialData: { isRecording: false },
    });
    testStores.recordingStartStore = recordingStartStore;
    testStores.transportStore = transportStore;
    return {
        recordingStartStore,
        transportStore,
        readRecordingEngaged: () => transportStore.value?.isRecording === true || recordingStartStore.value === true,
    };
});

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    startWindowVisibilityObservation: mocks.startWindowVisibilityObservation,
}));

vi.mock('#/modules/Yeast/useCases', () => ({
    teardownYeastRuntime: mocks.teardownYeastRuntime,
}));

vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: mocks.isDesktopRuntime,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../installExternalFileDropGuard', () => ({
    installExternalFileDropGuard: mocks.installExternalFileDropGuard,
}));

vi.mock('../registerGlobalErrorHandlers', () => ({
    registerGlobalErrorHandlers: mocks.registerGlobalErrorHandlers,
}));

const createLogger = (): Logger => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setWriters: vi.fn(),
});

const countEventListenerCalls = (calls: readonly (readonly unknown[])[], eventType: string): number =>
    calls.filter(([type]) => type === eventType).length;

const createBeforeUnloadEvent = (): { event: Event; getReturnValue: () => unknown } => {
    const event = new Event('beforeunload', { cancelable: true });
    let assignedReturnValue: unknown = undefined;
    Object.defineProperty(event, 'returnValue', {
        configurable: true,
        get: () => assignedReturnValue,
        set: (value: unknown) => {
            assignedReturnValue = value;
        },
    });
    return {
        event,
        getReturnValue: () => assignedReturnValue,
    };
};

describe('installPageLifecycleHandlers', () => {
    let disposeLifecycle: (() => void) | undefined;
    let disposeProcessor: ReturnType<typeof vi.fn<() => void>>;
    let reattachDisposeProcessor: ReturnType<typeof vi.fn<() => void>>;
    let reattachWebMidiRealtimeProcessor: ReturnType<typeof vi.fn<() => () => void>>;

    beforeEach(() => {
        const stores = getTestStores();
        stores.crdtAutoSavePendingStore.set(false);
        stores.recordingStartStore.set(false);
        stores.transportStore.set({ isRecording: false });
        stores.loopStationStore.set({ slots: [] });

        mocks.cleanupUnusedFreezeFiles.mockReset().mockResolvedValue(undefined);
        mocks.destroyWebMidi.mockReset();
        mocks.initWebMidi.mockReset().mockResolvedValue(undefined);
        mocks.stopWindowVisibilityObservation.mockReset();
        mocks.startWindowVisibilityObservation.mockReset().mockReturnValue(mocks.stopWindowVisibilityObservation);
        mocks.teardownYeastRuntime.mockReset();
        mocks.isDesktopRuntime.mockReset().mockReturnValue(false);
        mocks.notifyUser.mockReset();
        mocks.disposeExternalFileDropGuard.mockReset();
        mocks.installExternalFileDropGuard.mockReset().mockReturnValue(mocks.disposeExternalFileDropGuard);
        mocks.disposeGlobalErrorHandlers.mockReset();
        mocks.registerGlobalErrorHandlers.mockReset().mockReturnValue(mocks.disposeGlobalErrorHandlers);

        disposeProcessor = vi.fn<() => void>();
        reattachDisposeProcessor = vi.fn<() => void>();
        reattachWebMidiRealtimeProcessor = vi.fn<() => () => void>(() => reattachDisposeProcessor);
    });

    afterEach(() => {
        disposeLifecycle?.();
        disposeLifecycle = undefined;
        vi.restoreAllMocks();
    });

    it('keeps MIDI and Yeast alive when beforeunload fires and is canceled while recording or saving', () => {
        getTestStores().transportStore.set({ isRecording: true });
        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        const { event, getReturnValue } = createBeforeUnloadEvent();
        window.dispatchEvent(event);

        expect(event.defaultPrevented).toBe(true);
        expect(getReturnValue()).toBe('');
        expect(mocks.destroyWebMidi).not.toHaveBeenCalled();
        expect(disposeProcessor).not.toHaveBeenCalled();
        expect(mocks.teardownYeastRuntime).not.toHaveBeenCalled();
        expect(mocks.cleanupUnusedFreezeFiles).not.toHaveBeenCalled();
    });

    it('tears down WebMIDI before Yeast and collects unused freeze files on non-persisted pagehide', () => {
        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        window.dispatchEvent(new Event('pagehide'));

        expect(mocks.destroyWebMidi).toHaveBeenCalledOnce();
        expect(disposeProcessor).toHaveBeenCalledOnce();
        expect(mocks.teardownYeastRuntime).toHaveBeenCalledOnce();
        expect(mocks.cleanupUnusedFreezeFiles).toHaveBeenCalledOnce();
        const [destroyOrder] = mocks.destroyWebMidi.mock.invocationCallOrder;
        const [disposeOrder] = disposeProcessor.mock.invocationCallOrder;
        const [teardownOrder] = mocks.teardownYeastRuntime.mock.invocationCallOrder;
        expect(destroyOrder).toBeLessThan(disposeOrder ?? Number.NEGATIVE_INFINITY);
        expect(disposeOrder).toBeLessThan(teardownOrder ?? Number.NEGATIVE_INFINITY);
    });

    it('skips freeze-file GC on bfcache pagehide and restores WebMIDI on persisted pageshow', () => {
        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));

        expect(mocks.destroyWebMidi).toHaveBeenCalledOnce();
        expect(disposeProcessor).toHaveBeenCalledOnce();
        expect(mocks.teardownYeastRuntime).toHaveBeenCalledOnce();
        expect(mocks.cleanupUnusedFreezeFiles).not.toHaveBeenCalled();

        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));

        expect(reattachWebMidiRealtimeProcessor).toHaveBeenCalledOnce();
        expect(mocks.initWebMidi).toHaveBeenCalledOnce();

        window.dispatchEvent(new Event('pagehide'));
        expect(reattachDisposeProcessor).toHaveBeenCalledOnce();
    });

    it('dynamically attaches beforeunload only when recording or background save is pending in web runtime', () => {
        const addSpy = vi.spyOn(window, 'addEventListener');
        const removeSpy = vi.spyOn(window, 'removeEventListener');

        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        expect(countEventListenerCalls(addSpy.mock.calls, 'beforeunload')).toBe(0);

        const stores = getTestStores();
        stores.recordingStartStore.set(true);
        expect(countEventListenerCalls(addSpy.mock.calls, 'beforeunload')).toBe(1);

        const recordingUnload = createBeforeUnloadEvent();
        window.dispatchEvent(recordingUnload.event);
        expect(recordingUnload.event.defaultPrevented).toBe(true);
        expect(recordingUnload.getReturnValue()).toBe('');
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'A recording is in progress — stop recording before leaving so your take is saved.',
            'warning'
        );

        stores.recordingStartStore.set(false);
        expect(countEventListenerCalls(removeSpy.mock.calls, 'beforeunload')).toBe(1);

        stores.crdtAutoSavePendingStore.set(true);
        expect(countEventListenerCalls(addSpy.mock.calls, 'beforeunload')).toBe(2);

        mocks.notifyUser.mockClear();
        const saveUnload = createBeforeUnloadEvent();
        window.dispatchEvent(saveUnload.event);
        expect(saveUnload.event.defaultPrevented).toBe(true);
        expect(saveUnload.getReturnValue()).toBe('');
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Your latest changes are still being saved — wait a moment before leaving.',
            'warning'
        );

        stores.crdtAutoSavePendingStore.set(false);
        expect(countEventListenerCalls(removeSpy.mock.calls, 'beforeunload')).toBe(2);

        stores.loopStationStore.set({
            slots: [createRecordingLoopSlot()],
        });
        expect(countEventListenerCalls(addSpy.mock.calls, 'beforeunload')).toBe(3);

        stores.loopStationStore.set({ slots: [] });
        expect(countEventListenerCalls(removeSpy.mock.calls, 'beforeunload')).toBe(3);
    });

    it('never attaches web beforeunload in the desktop runtime', () => {
        mocks.isDesktopRuntime.mockReturnValue(true);
        const addSpy = vi.spyOn(window, 'addEventListener');

        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        const stores = getTestStores();
        stores.transportStore.set({ isRecording: true });
        stores.crdtAutoSavePendingStore.set(true);

        expect(countEventListenerCalls(addSpy.mock.calls, 'beforeunload')).toBe(0);
    });

    it('treats repeated pagehide events as idempotent and ignores non-persisted pageshow', () => {
        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
        window.dispatchEvent(new Event('pagehide'));

        expect(mocks.destroyWebMidi).toHaveBeenCalledOnce();
        expect(disposeProcessor).toHaveBeenCalledOnce();
        expect(mocks.teardownYeastRuntime).toHaveBeenCalledOnce();
        expect(mocks.cleanupUnusedFreezeFiles).not.toHaveBeenCalled();

        window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));

        expect(reattachWebMidiRealtimeProcessor).not.toHaveBeenCalled();
        expect(mocks.initWebMidi).not.toHaveBeenCalled();
    });

    it('detaches an active beforeunload listener on dispose and avoids double-disposing after pagehide', () => {
        const removeSpy = vi.spyOn(window, 'removeEventListener');
        getTestStores().transportStore.set({ isRecording: true });

        disposeLifecycle = installPageLifecycleHandlers({
            disposeWebMidiRealtimeProcessor: disposeProcessor,
            reattachWebMidiRealtimeProcessor,
            logger: createLogger(),
        });

        window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
        expect(disposeProcessor).toHaveBeenCalledOnce();
        expect(mocks.teardownYeastRuntime).toHaveBeenCalledOnce();

        disposeLifecycle();
        disposeLifecycle = undefined;

        expect(countEventListenerCalls(removeSpy.mock.calls, 'beforeunload')).toBe(1);
        expect(disposeProcessor).toHaveBeenCalledOnce();
        expect(mocks.teardownYeastRuntime).toHaveBeenCalledOnce();
    });
});
