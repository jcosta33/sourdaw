import { change, clone, toJS } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { logger } from '#/infra/logger/appLogger';
import {
    configureAutomergeStoragePort,
    createAutomergeStoragePreview,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    removeTrack,
    projectTrackToLiveStrip,
    restoreTrackSnapshot,
    toggleInputMonitoring,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import {
    captureProjectRootIdentity,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    removeCrdtDoc,
    replaceCrdtDoc,
    replaceCrdtDocInLineage,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { type AudioEngine } from '../../../models/AudioEngineState';
import { rearmCommittedTrackInputMonitoring } from '../../../useCases/audioRecorder/rearmCommittedTrackInputMonitoring';
import { reconcileAutoInputMonitoring } from '../../../useCases/audioRecorder/reconcileAutoInputMonitoring';
import { startInputMonitoring } from '../../../useCases/audioRecorder/startInputMonitoring';
import { stopInputMonitoring } from '../../../useCases/audioRecorder/stopInputMonitoring';
import { syncAutoInputMonitoring } from '../../../useCases/audioRecorder/syncAutoInputMonitoring';
import { inputMonitoringSession } from '../inputMonitoringSession';
import { stopInputMonitoring as stopRuntimeInputMonitoring } from '../stopInputMonitoring';

const engine = vi.hoisted(() => ({
    createMediaStreamSource: vi.fn(),
    ensureTrackStrip: vi.fn(),
    removeTrackStrip: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackVcaMultiplier: vi.fn(),
    setTrackPan: vi.fn(),
    setTrackMute: vi.fn(),
    setTrackSoloGate: vi.fn(),
}));

const getUserMedia = vi.fn<() => Promise<{ getTracks: () => Array<{ stop: () => void }> }>>();

const audioEngine = {
    context: { createMediaStreamSource: engine.createMediaStreamSource },
    ensureTrackStrip: engine.ensureTrackStrip,
    initializeTrackStripFromSnapshot: engine.initializeTrackStripFromSnapshot,
    setTrackGain: engine.setTrackGain,
    setTrackVcaMultiplier: engine.setTrackVcaMultiplier,
    setTrackPan: engine.setTrackPan,
    setTrackMute: engine.setTrackMute,
    setTrackSoloGate: engine.setTrackSoloGate,
    getRuntimeGraphRevision: () => 0,
} as unknown as AudioEngine;
vi.mock('../../../useCases/engineAccess/removeTrackStrip', () => ({
    removeTrackStrip: engine.removeTrackStrip,
}));

function deferredGrant() {
    let grant: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void = () => {
        throw new Error('Capture request was not started');
    };
    const request = new Promise<{ getTracks: () => Array<{ stop: () => void }> }>((resolve) => {
        grant = resolve;
    });
    return { request, grant };
}

describe('track deletion releases the input monitor at Command commit', () => {
    // inject caches its first resolved bus; keep that actual emitter observable across cases.
    const emittedEvent = vi.fn(async () => undefined);
    const originalMediaDevices = globalThis.navigator.mediaDevices;
    const source = { connect: vi.fn(), disconnect: vi.fn() };
    const connectedGains = new Set<unknown>();
    const inputTrack = { stop: vi.fn() };
    const stream = { getTracks: vi.fn(() => [inputTrack]) };
    const gains = new Map([
        ['a', { id: 'gain-a' }],
        ['b', { id: 'gain-b' }],
    ]);
    const commitRefusal = new Error('Refused track transaction');
    let refuseCommit: boolean;
    let failAfterPublication: boolean;
    let afterPublication: (() => void) | undefined;
    let docTrackIdsAtConnect: string[][];
    let docTrackIdsAtStop: string[];
    let docTrackIdsAtDisconnect: string[][];
    let unsubscribe: (() => void) | undefined;

    function docTrackIds(): string[] {
        const doc = getCrdtDoc('root');
        if (!doc) {
            throw new Error('Expected a registered committed root');
        }
        const slot = doc.tracks;
        if (!slot || typeof slot !== 'object' || !('tracks' in slot) || !Array.isArray(slot.tracks)) {
            throw new Error('Expected committed tracks in the document');
        }
        return slot.tracks.map((track: { id: string }) => track.id);
    }

    function liveTrackIds(): string[] {
        return trackStore.value?.tracks.map((track) => track.id) ?? [];
    }

    function monitorOwners(): string[] {
        return [...inputMonitoringSession.trackKeys.keys()].sort();
    }

    function committedInputMonitoring(trackId: string): unknown {
        const doc = getCrdtDoc('root');
        if (!doc) {
            throw new Error('Expected a registered committed root');
        }
        const slot = doc.tracks;
        if (!slot || typeof slot !== 'object' || !('tracks' in slot) || !Array.isArray(slot.tracks)) {
            throw new Error('Expected committed tracks in the document');
        }
        return slot.tracks.find((track: { id: string }) => track.id === trackId)?.inputMonitoring;
    }

    function changeCommittedInput(inputId: string | null): void {
        mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputId: string | null }> } }>({
            id: 'root',
            changeFn: (document) => {
                const track = document.tracks.tracks.find((track) => track.id === 'a');
                if (!track) {
                    throw new Error('Expected committed hidden owner');
                }
                track.inputId = inputId;
            },
        });
    }

    function watchRuntimeRemovalUnsubscribe() {
        const subscribe = trackStore.subscribe.bind(trackStore);
        const stopped = vi.fn();
        const spy = vi.spyOn(trackStore, 'subscribe').mockImplementation((listener) => {
            const unsubscribe = subscribe(listener);
            return () => {
                stopped();
                unsubscribe();
            };
        });
        return { stopped, restore: () => spy.mockRestore() };
    }

    beforeEach(() => {
        fillAudioEngineToken(audioEngine);
        fillActionDispatchRegisteredPorts();
        configureAutomergeStoragePort(null);
        stopInputMonitoring();
        vi.clearAllMocks();
        getUserMedia.mockReset();
        createCrdtDoc('root');
        refuseCommit = false;
        failAfterPublication = false;
        afterPublication = undefined;
        transportStore.set(defaultTransportState);
        docTrackIdsAtConnect = [];
        docTrackIdsAtStop = [];
        docTrackIdsAtDisconnect = [];
        connectedGains.clear();
        gains.set('a', { id: 'gain-a' });
        gains.set('b', { id: 'gain-b' });
        clearHandlerRegistry();
        const handlers = getArrangementHandlers();
        registerHandlerMap({
            removeTrack: handlers.removeTrack,
            removeAllTracks: handlers.removeAllTracks,
            discardCreatedTrack: handlers.discardCreatedTrack,
            discardCreatedTracks: handlers.discardCreatedTracks,
            restoreTrack: handlers.restoreTrack,
            restoreTracks: handlers.restoreTracks,
            setTrackInput: handlers.setTrackInput,
            restoreTrackInput: handlers.restoreTrackInput,
        });
        clearUndoHistory();
        emittedEvent.mockReset().mockResolvedValue(undefined);
        setArrangementEventBus({ emit: emittedEvent });
        configureAutomergeStoragePort({
            getDoc: (id) => getCrdtDoc(id),
            getSemanticMessage: () => undefined,
            hasDoc: (id) => getCrdtDoc(id) !== undefined,
            mutateDoc: ({ docId, changeFn, message, snapshotTransaction, changedKeys }) => {
                if (refuseCommit) {
                    throw commitRefusal;
                }
                mutateCrdtDoc({ id: docId, changeFn, message, snapshotTransaction, localSlots: changedKeys });
                afterPublication?.();
                if (failAfterPublication) {
                    throw commitRefusal;
                }
            },
        });
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 'a', name: 'Audio A', kind: 'audio', withoutDefaultDevice: true }),
                    inputMonitoring: 'on',
                },
                {
                    ...createTrack({ id: 'b', name: 'Audio B', kind: 'audio', withoutDefaultDevice: true }),
                    inputMonitoring: 'on',
                },
            ],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        getUserMedia.mockResolvedValue(stream);
        engine.createMediaStreamSource.mockReturnValue(source);
        engine.ensureTrackStrip.mockImplementation((trackId: string) => ({ gainNode: gains.get(trackId) }));
        inputTrack.stop.mockImplementation(() => {
            docTrackIdsAtStop = docTrackIds();
        });
        engine.initializeTrackStripFromSnapshot.mockReturnValue({ acceptance: 'accepted', application: 'applied' });
        source.connect.mockImplementation((destination: unknown) => {
            connectedGains.add(destination);
            docTrackIdsAtConnect.push(docTrackIds());
        });
        source.disconnect.mockImplementation((destination?: unknown) => {
            if (destination === undefined) {
                connectedGains.clear();
            } else {
                connectedGains.delete(destination);
            }
            docTrackIdsAtDisconnect.push(docTrackIds());
        });
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: { getUserMedia },
            configurable: true,
        });
        initInputMonitoringProjectAccess();
        unsubscribe = syncAutoInputMonitoring();
    });

    afterEach(() => {
        refuseCommit = false;
        failAfterPublication = false;
        unsubscribe?.();
        unsubscribe = undefined;
        stopInputMonitoring();
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Object.defineProperty(globalThis.navigator, 'mediaDevices', {
            value: originalMediaDevices,
            configurable: true,
        });
    });

    it('retains a committed On owner after an aborted restored Off projection', async () => {
        await startInputMonitoring('a', null);
        source.disconnect.mockClear();
        inputTrack.stop.mockClear();
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected visible tracks before version restore');
        }
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            restoreTrackSnapshot({
                tracks: state.tracks.map((track) =>
                    track.id === 'a' ? { ...track, inputMonitoring: 'off' as const } : track
                ),
                selectedTrackId: state.selectedTrackId,
            });
        });
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        const observe = () => ({
            committedMode: committedInputMonitoring('a'),
            projectedMode: trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring,
            owners: monitorOwners(),
            trackKey: inputMonitoringSession.trackKeys.has('a'),
            capture: inputMonitoringSession.captures.has(null),
            stopCount: inputTrack.stop.mock.calls.length,
            disconnectedOwner: source.disconnect.mock.calls.some(([destination]) => destination === gains.get('a')),
            connectedOwner: connectedGains.has(gains.get('a')),
        });
        const beforeAbort = observe();
        transaction.abort();
        const afterAbort = observe();
        expect({ beforeAbort, afterAbort }).toEqual({
            beforeAbort: {
                committedMode: 'on',
                projectedMode: 'off',
                owners: ['a'],
                trackKey: true,
                capture: true,
                stopCount: 0,
                disconnectedOwner: false,
                connectedOwner: true,
            },
            afterAbort: {
                committedMode: 'on',
                projectedMode: 'on',
                owners: ['a'],
                trackKey: true,
                capture: true,
                stopCount: 0,
                disconnectedOwner: false,
                connectedOwner: true,
            },
        });
    });

    it.each(['abort', 'refused', 'commit'] as const)(
        'settles a restored Off owner only at transaction outcome while preserving a shared survivor, terminal=%s',
        async (terminal) => {
            await startInputMonitoring('a', null);
            await startInputMonitoring('b', null);
            const originalCapture = inputMonitoringSession.captures.get(null);
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before restore');
            }
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                restoreTrackSnapshot({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'a' ? { ...track, inputMonitoring: 'off' } : track
                    ),
                });
            });
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(committedInputMonitoring('a')).toBe('on');
                expect(trackStore.value?.tracks[0]?.inputMonitoring).toBe('off');
                expect(monitorOwners()).toEqual(['a', 'b']);
                expect(connectedGains.has(gains.get('a'))).toBe(true);
                expect(source.disconnect).not.toHaveBeenCalled();
                if (terminal === 'commit') {
                    transaction.commit();
                } else if (terminal === 'refused') {
                    refuseCommit = true;
                    expect(() => transaction.commit()).toThrow(commitRefusal);
                }
            } finally {
                refuseCommit = false;
                transaction.abort();
            }
            const expectedMode = terminal === 'commit' ? 'off' : 'on';
            expect(committedInputMonitoring('a')).toBe(expectedMode);
            expect(trackStore.value?.tracks[0]?.inputMonitoring).toBe(expectedMode);
            expect(monitorOwners()).toEqual(terminal === 'commit' ? ['b'] : ['a', 'b']);
            expect(connectedGains.has(gains.get('a'))).toBe(terminal !== 'commit');
            expect(connectedGains.has(gains.get('b'))).toBe(true);
            expect(inputMonitoringSession.captures.get(null)).toBe(originalCapture);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledOnce();
            if (terminal === 'commit') {
                expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
                const remaining = trackStore.value;
                if (!remaining) {
                    throw new Error('Expected survivor before final Off');
                }
                const lastOff = runWithAutomergeStorageTransaction(undefined, () =>
                    restoreTrackSnapshot({
                        ...remaining,
                        tracks: remaining.tracks.map((track) => ({ ...track, inputMonitoring: 'off' })),
                    })
                );
                if (lastOff.status === 'threw') {
                    throw lastOff.error;
                }
                lastOff.commit();
                expect(monitorOwners()).toEqual([]);
                expect(connectedGains.size).toBe(0);
                expect(inputMonitoringSession.captures.has(null)).toBe(false);
                expect(inputTrack.stop).toHaveBeenCalledOnce();
            } else {
                expect(source.disconnect).not.toHaveBeenCalled();
            }
        }
    );

    it.each([
        ['audio', 'abort'],
        ['audio', 'commit'],
        ['midi', 'abort'],
        ['midi', 'commit'],
        ['auto', 'abort'],
        ['auto', 'commit'],
    ] as const)('settles a pending %s grant during optimistic Off before %s', async (kind, terminal) => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before pending restore');
        }
        const pending = deferredGrant();
        getUserMedia.mockReturnValueOnce(pending.request);
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) => {
                if (kind === 'auto') {
                    return { ...track, armed: track.id === 'a', inputMonitoring: track.id === 'a' ? 'auto' : 'off' };
                }
                return { ...track, kind };
            }),
        });
        flushAutomergeStorageWrites();
        const opening = startInputMonitoring('a', null);
        const before = trackStore.value;
        if (!before) {
            throw new Error('Expected tracks before Off snapshot');
        }
        const transaction = runWithAutomergeStorageTransaction(undefined, () =>
            restoreTrackSnapshot({
                ...before,
                tracks: before.tracks.map((track) => (track.id === 'a' ? { ...track, inputMonitoring: 'off' } : track)),
            })
        );
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            pending.grant(stream);
            expect(await opening).toBe(true);
            expect(committedInputMonitoring('a')).toBe(kind === 'auto' ? 'auto' : 'on');
            expect(trackStore.value?.tracks[0]?.inputMonitoring).toBe('off');
            expect(monitorOwners()).toEqual(['a']);
            expect(inputMonitoringSession.trackKeys.has('a')).toBe(true);
            expect(inputMonitoringSession.captures.has(null)).toBe(true);
            expect(connectedGains.has(gains.get('a'))).toBe(true);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            if (terminal === 'commit') {
                transaction.commit();
            }
        } finally {
            transaction.abort();
        }
        const committed = terminal === 'commit';
        const priorMode = kind === 'auto' ? 'auto' : 'on';
        const expectedMode = committed ? 'off' : priorMode;
        expect(committedInputMonitoring('a')).toBe(expectedMode);
        expect(trackStore.value?.tracks[0]?.inputMonitoring).toBe(expectedMode);
        expect(monitorOwners()).toEqual(committed ? [] : ['a']);
        expect(inputMonitoringSession.trackKeys.has('a')).toBe(!committed);
        expect(inputMonitoringSession.captures.has(null)).toBe(!committed);
        expect(connectedGains.has(gains.get('a'))).toBe(!committed);
        expect(inputTrack.stop).toHaveBeenCalledTimes(committed ? 1 : 0);
        expect(getUserMedia).toHaveBeenCalledOnce();
    });

    it('admits an explicit On gesture before disarmed Auto commits and retains its owner through unrelated publication', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before gesture');
        }
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) => ({ ...track, armed: false, inputMonitoring: 'auto' })),
        });
        flushAutomergeStorageWrites();
        const transaction = runWithAutomergeStorageTransaction(undefined, () => toggleInputMonitoring('a'));
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            await vi.waitFor(() => expect(connectedGains.has(gains.get('a'))).toBe(true));
            expect(committedInputMonitoring('a')).toBe('auto');
            const projected = trackStore.value;
            if (!projected) {
                throw new Error('Expected optimistic On track');
            }
            transaction.scope(() =>
                restoreTrackSnapshot({
                    ...projected,
                    tracks: projected.tracks.map((track) => (track.id === 'b' ? { ...track, name: 'Renamed' } : track)),
                })
            );
            expect(monitorOwners()).toEqual(['a']);
            expect(source.disconnect).not.toHaveBeenCalled();
            transaction.commit();
            expect(committedInputMonitoring('a')).toBe('on');
            expect(trackStore.value?.tracks[0]?.inputMonitoring).toBe('on');
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledOnce();
        } finally {
            transaction.abort();
        }
    });

    it('rejects a pending optimistic On grant after committed deletion removes the track identity', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before gesture');
        }
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) => ({ ...track, armed: false, inputMonitoring: 'auto' })),
        });
        flushAutomergeStorageWrites();
        const pending = deferredGrant();
        getUserMedia.mockReturnValueOnce(pending.request);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => toggleInputMonitoring('a'));
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            expect(committedInputMonitoring('a')).toBe('auto');
            expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring).toBe('on');
            mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string }> } }>({
                id: 'root',
                changeFn: (document) => {
                    const index = document.tracks.tracks.findIndex((track) => track.id === 'a');
                    document.tracks.tracks.splice(index, 1);
                },
            });
            expect(docTrackIds()).toEqual(['b']);
            expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring).toBe('on');
            pending.grant(stream);
            await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
            expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
            expect(source.connect).not.toHaveBeenCalledWith(gains.get('a'));
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            expect(monitorOwners()).toEqual([]);
            expect(inputMonitoringSession.captures.has(null)).toBe(false);
            expect(connectedGains.size).toBe(0);
        } finally {
            transaction.abort();
        }
    });

    it('rejects a pending optimistic On grant after the requesting root is replaced', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before gesture');
        }
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === 'a' ? { ...track, armed: false, inputMonitoring: 'auto' } : track
            ),
        });
        flushAutomergeStorageWrites();
        const pending = deferredGrant();
        getUserMedia.mockReturnValueOnce(pending.request);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => toggleInputMonitoring('a'));
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
            expect(committedInputMonitoring('a')).toBe('auto');
            expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring).toBe('on');
            const outgoingRootIdentity = captureProjectRootIdentity();
            const outgoing = getCrdtDoc<Record<string, unknown>>('root');
            if (!outgoing) {
                throw new Error('Expected outgoing committed root');
            }
            replaceCrdtDoc({ id: 'root', doc: clone(outgoing) });
            expect(captureProjectRootIdentity()).not.toBe(outgoingRootIdentity);
            engine.ensureTrackStrip.mockClear();
            source.connect.mockClear();

            pending.grant(stream);
            await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
            expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
            expect(source.connect).not.toHaveBeenCalledWith(gains.get('a'));
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            expect(monitorOwners()).toEqual([]);
            expect(inputMonitoringSession.captures.has(null)).toBe(false);

            const successorStop = vi.fn();
            const successorStream = { getTracks: () => [{ stop: successorStop }] };
            const successorSource = { connect: vi.fn(), disconnect: vi.fn() };
            getUserMedia.mockResolvedValueOnce(successorStream);
            engine.createMediaStreamSource.mockReturnValueOnce(successorSource);
            await expect(
                Promise.all([startInputMonitoring('a', null), startInputMonitoring('b', null)])
            ).resolves.toEqual([true, true]);
            expect(successorSource.connect).toHaveBeenCalledWith(gains.get('a'));
            expect(successorSource.connect).toHaveBeenCalledWith(gains.get('b'));
            expect(monitorOwners()).toEqual(['a', 'b']);
            expect(successorStop).not.toHaveBeenCalled();
        } finally {
            transaction.abort();
        }
    });

    it.each(['auto', 'off'] as const)(
        'admits a pending optimistic On grant over unchanged committed %s through an unrelated commit',
        async (initialMode) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before gesture');
            }
            restoreTrackSnapshot({
                ...state,
                tracks: state.tracks.map((track) => ({ ...track, armed: false, inputMonitoring: initialMode })),
            });
            flushAutomergeStorageWrites();
            const pending = deferredGrant();
            getUserMedia.mockReturnValueOnce(pending.request);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                if (initialMode === 'off') {
                    toggleInputMonitoring('a');
                }
                toggleInputMonitoring('a');
            });
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(committedInputMonitoring('a')).toBe(initialMode);
                expect(monitorOwners()).toEqual(['a']);
                const beforeUnrelatedCommit = getCrdtDoc('root');
                mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string; name: string }> } }>({
                    id: 'root',
                    changeFn: (document) => {
                        const other = document.tracks.tracks.find((track) => track.id === 'b');
                        if (!other) {
                            throw new Error('Expected independent track');
                        }
                        other.name = 'Unrelated committed rename';
                    },
                });
                expect(getCrdtDoc('root')).not.toBe(beforeUnrelatedCommit);
                expect(committedInputMonitoring('a')).toBe(initialMode);
                expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring).toBe('on');
                pending.grant(stream);
                await vi.waitFor(() => expect(connectedGains.has(gains.get('a'))).toBe(true));
                expect(source.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
                expect(inputMonitoringSession.captures.has(null)).toBe(true);
                transaction.commit();
                expect(committedInputMonitoring('a')).toBe('on');
                expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring).toBe('on');
                expect(monitorOwners()).toEqual(['a']);
                expect(inputTrack.stop).not.toHaveBeenCalled();
                expect(getUserMedia).toHaveBeenCalledOnce();
            } finally {
                transaction.abort();
            }
        }
    );

    it.each([
        ['mode', false],
        ['mode', true],
        ['input', false],
        ['input', true],
        ['kind', false],
        ['arm', false],
    ] as const)(
        'rejects a pending optimistic On grant after the committed owner changes %s, subscriber disposed=%s',
        async (changeKind, disposed) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before gesture');
            }
            if (changeKind === 'arm') {
                transportStore.set({ ...defaultTransportState, isPlaying: true });
            }
            restoreTrackSnapshot({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    armed: changeKind === 'arm' && track.id === 'a',
                    inputMonitoring: 'auto',
                })),
            });
            flushAutomergeStorageWrites();
            const pending = deferredGrant();
            getUserMedia.mockReturnValueOnce(pending.request);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => toggleInputMonitoring('a'));
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(committedInputMonitoring('a')).toBe('auto');
                const projectedBefore = trackStore.value?.tracks.find((track) => track.id === 'a');
                expect(projectedBefore).toEqual(
                    expect.objectContaining({ inputMonitoring: 'on', inputId: null, kind: 'audio' })
                );
                if (disposed) {
                    unsubscribe?.();
                    unsubscribe = undefined;
                }
                mutateCrdtDoc<{
                    tracks: {
                        tracks: Array<{
                            id: string;
                            inputMonitoring: 'auto' | 'on' | 'off';
                            inputId: string | null;
                            kind: 'audio' | 'midi' | 'bus' | 'master' | 'folder';
                            armed: boolean;
                        }>;
                    };
                }>({
                    id: 'root',
                    changeFn: (document) => {
                        const track = document.tracks.tracks.find((candidate) => candidate.id === 'a');
                        if (!track) {
                            throw new Error('Expected committed owner before mutation');
                        }
                        if (changeKind === 'mode') {
                            track.inputMonitoring = 'off';
                        } else if (changeKind === 'input') {
                            track.inputId = 'committed-input';
                        } else if (changeKind === 'kind') {
                            track.kind = 'midi';
                        } else {
                            track.armed = false;
                        }
                    },
                });
                const committed = getCrdtDoc<{
                    tracks: {
                        tracks: Array<{
                            id: string;
                            inputMonitoring: string;
                            inputId: string | null;
                            kind: string;
                            armed: boolean;
                        }>;
                    };
                }>('root')?.tracks.tracks.find((track) => track.id === 'a');
                const projected = trackStore.value?.tracks.find((track) => track.id === 'a');
                if (changeKind === 'mode') {
                    expect(committed?.inputMonitoring).toBe('off');
                } else if (changeKind === 'input') {
                    expect(committed?.inputId).toBe('committed-input');
                } else if (changeKind === 'kind') {
                    expect(committed?.kind).toBe('midi');
                } else {
                    expect(committed?.armed).toBe(false);
                }
                expect(projected).toEqual(
                    expect.objectContaining({ inputMonitoring: 'on', inputId: null, kind: 'audio' })
                );
                pending.grant(stream);
                await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
                expect({
                    ensureCalls: engine.ensureTrackStrip.mock.calls.filter(([trackId]) => trackId === 'a').length,
                    connectCalls: source.connect.mock.calls.filter(([destination]) => destination === gains.get('a'))
                        .length,
                    stopCalls: inputTrack.stop.mock.calls.length,
                    owners: monitorOwners(),
                    capture: inputMonitoringSession.captures.has(null),
                    connected: connectedGains.has(gains.get('a')),
                }).toEqual({
                    ensureCalls: 0,
                    connectCalls: 0,
                    stopCalls: 1,
                    owners: [],
                    capture: false,
                    connected: false,
                });
            } finally {
                transaction.abort();
            }
        }
    );

    it.each(['delete', 'off'] as const)(
        'settles a shared grant only for the survivor after an optimistic On owner receives committed %s',
        async (supersession) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before gesture');
            }
            restoreTrackSnapshot({
                ...state,
                tracks: state.tracks.map((track) =>
                    track.id === 'a' ? { ...track, armed: false, inputMonitoring: 'auto' } : track
                ),
            });
            flushAutomergeStorageWrites();
            const pending = deferredGrant();
            getUserMedia.mockReturnValueOnce(pending.request);
            const survivorOpening = startInputMonitoring('b', null);
            const transaction = runWithAutomergeStorageTransaction(undefined, () => toggleInputMonitoring('a'));
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputMonitoring: string }> } }>({
                    id: 'root',
                    changeFn: (document) => {
                        const index = document.tracks.tracks.findIndex((track) => track.id === 'a');
                        const track = document.tracks.tracks[index];
                        if (!track) {
                            throw new Error('Expected committed owner before shared grant supersession');
                        }
                        if (supersession === 'delete') {
                            document.tracks.tracks.splice(index, 1);
                        } else {
                            track.inputMonitoring = 'off';
                        }
                    },
                });
                expect(docTrackIds()).toEqual(supersession === 'delete' ? ['b'] : ['a', 'b']);
                expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputMonitoring).toBe('on');
                pending.grant(stream);
                expect(await survivorOpening).toBe(true);
                expect(monitorOwners()).toEqual(['b']);
                expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
                expect(source.connect).toHaveBeenCalledExactlyOnceWith(gains.get('b'));
                expect(connectedGains.has(gains.get('b'))).toBe(true);
                expect(inputMonitoringSession.captures.has(null)).toBe(true);
                expect(inputTrack.stop).not.toHaveBeenCalled();
                expect(getUserMedia).toHaveBeenCalledOnce();
            } finally {
                transaction.abort();
            }
        }
    );

    it('keeps an admitted committed input replacement and shared survivor when the old optimistic On grant settles', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before gesture');
        }
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === 'a' ? { ...track, armed: false, inputMonitoring: 'auto' } : track
            ),
        });
        flushAutomergeStorageWrites();
        const oldGrant = deferredGrant();
        const selectedGrant = deferredGrant();
        const selectedTrack = { stop: vi.fn() };
        const selectedStream = { getTracks: () => [selectedTrack] };
        const selectedSource = {
            connect: vi.fn((destination: unknown) => connectedGains.add(destination)),
            disconnect: vi.fn((destination: unknown) => connectedGains.delete(destination)),
        };
        engine.createMediaStreamSource.mockImplementation((grantedStream) =>
            grantedStream === selectedStream ? selectedSource : source
        );
        getUserMedia.mockReturnValueOnce(oldGrant.request).mockReturnValueOnce(selectedGrant.request);
        const survivorOpening = startInputMonitoring('b', null);
        const transaction = runWithAutomergeStorageTransaction(undefined, () => toggleInputMonitoring('a'));
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            mutateCrdtDoc<{
                tracks: { tracks: Array<{ id: string; inputId: string | null; inputMonitoring: string }> };
            }>({
                id: 'root',
                changeFn: (document) => {
                    const track = document.tracks.tracks.find((candidate) => candidate.id === 'a');
                    if (!track) {
                        throw new Error('Expected committed track before input supersession');
                    }
                    track.inputMonitoring = 'on';
                    track.inputId = 'selected-input';
                },
            });
            expect(trackStore.value?.tracks.find((track) => track.id === 'a')?.inputId).toBe(null);
            expect(inputMonitoringSession.trackKeys.get('a')).toBe('selected-input');
            selectedGrant.grant(selectedStream);
            await vi.waitFor(() => expect(selectedSource.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a')));
            oldGrant.grant(stream);
            expect(await survivorOpening).toBe(true);
            expect(source.connect).toHaveBeenCalledExactlyOnceWith(gains.get('b'));
            expect(engine.ensureTrackStrip.mock.calls.filter(([trackId]) => trackId === 'a')).toHaveLength(1);
            expect(monitorOwners()).toEqual(['a', 'b']);
            expect(inputMonitoringSession.trackKeys.get('a')).toBe('selected-input');
            expect(inputMonitoringSession.captures.get(null)?.monitorEdges.has('a')).toBe(false);
            expect(inputMonitoringSession.captures.get('selected-input')?.monitorEdges.has('a')).toBe(true);
            expect(connectedGains.has(gains.get('a'))).toBe(true);
            expect(connectedGains.has(gains.get('b'))).toBe(true);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(selectedTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledTimes(2);
        } finally {
            transaction.abort();
        }
    });

    it.each([
        ['off', 'abort'],
        ['off', 'commit'],
        ['disarm', 'abort'],
        ['disarm', 'commit'],
        ['kind', 'abort'],
        ['kind', 'commit'],
    ] as const)('preserves committed Auto capture during optimistic %s until %s', async (changeKind, terminal) => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before Auto admission');
        }
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                armed: track.id === 'a',
                inputMonitoring: track.id === 'a' ? 'auto' : 'off',
            })),
        });
        flushAutomergeStorageWrites();
        expect(await startInputMonitoring('a', null)).toBe(true);
        const originalCapture = inputMonitoringSession.captures.get(null);
        const before = trackStore.value;
        if (!before) {
            throw new Error('Expected tracks before optimistic Auto restore');
        }
        const transaction = runWithAutomergeStorageTransaction(undefined, () =>
            restoreTrackSnapshot({
                ...before,
                tracks: before.tracks.map((track) => {
                    if (track.id !== 'a') {
                        return track;
                    }
                    if (changeKind === 'off') {
                        return { ...track, inputMonitoring: 'off' };
                    }
                    if (changeKind === 'disarm') {
                        return { ...track, armed: false };
                    }
                    return { ...track, kind: 'midi' };
                }),
            })
        );
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            expect(monitorOwners()).toEqual(['a']);
            expect(inputMonitoringSession.captures.get(null)).toBe(originalCapture);
            expect(connectedGains.has(gains.get('a'))).toBe(true);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            if (terminal === 'commit') {
                transaction.commit();
            }
        } finally {
            transaction.abort();
        }
        expect(monitorOwners()).toEqual(terminal === 'commit' ? [] : ['a']);
        expect(connectedGains.has(gains.get('a'))).toBe(terminal !== 'commit');
        expect(inputMonitoringSession.captures.has(null)).toBe(terminal !== 'commit');
        expect(inputTrack.stop).toHaveBeenCalledTimes(terminal === 'commit' ? 1 : 0);
        expect(getUserMedia).toHaveBeenCalledOnce();
        const raw = getCrdtDoc<{
            tracks: { tracks: Array<{ id: string; inputMonitoring: string; armed: boolean; kind: string }> };
        }>('root')?.tracks.tracks[0];
        const projected = trackStore.value?.tracks[0];
        expect(raw?.inputMonitoring).toBe(projected?.inputMonitoring);
        expect(raw?.armed).toBe(projected?.armed);
        expect(raw?.kind).toBe(projected?.kind);
    });

    it('rearms committed Auto after engine teardown retains its admission while leaving On to explicit rearm', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before Auto admission');
        }
        restoreTrackSnapshot({
            ...state,
            tracks: state.tracks.map((track) =>
                track.id === 'a' ? { ...track, armed: true, inputMonitoring: 'auto' } : track
            ),
        });
        flushAutomergeStorageWrites();
        expect(await startInputMonitoring('a', null)).toBe(true);
        expect(await startInputMonitoring('b', null)).toBe(true);
        const nextStop = vi.fn();
        const nextStream = { getTracks: () => [{ stop: nextStop }] };
        getUserMedia.mockResolvedValueOnce(nextStream);
        stopRuntimeInputMonitoring();
        expect(monitorOwners()).toEqual([]);
        expect(inputTrack.stop).toHaveBeenCalledOnce();
        reconcileAutoInputMonitoring();
        await vi.waitFor(() => expect(inputMonitoringSession.captures.get(null)?.monitorStream).toBe(nextStream));
        expect(monitorOwners()).toEqual(['a']);
        expect(connectedGains.has(gains.get('a'))).toBe(true);
        expect(connectedGains.has(gains.get('b'))).toBe(false);
        expect(nextStop).not.toHaveBeenCalled();
        expect(getUserMedia).toHaveBeenCalledTimes(2);
    });

    it('retains both owners after a refused single delete, then releases only committed owners', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        source.disconnect.mockClear();

        refuseCommit = true;
        await expect(executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } })).rejects.toBe(commitRefusal);
        refuseCommit = false;
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(liveTrackIds()).toEqual(['a', 'b']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(source.disconnect).not.toHaveBeenCalled();
        expect(docTrackIdsAtDisconnect).toEqual([]);
        expect(inputTrack.stop).not.toHaveBeenCalled();

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
        expect(docTrackIds()).toEqual(['b']);
        expect(liveTrackIds()).toEqual(['b']);
        expect(monitorOwners()).toEqual(['b']);
        expect(source.disconnect).toHaveBeenCalledWith(gains.get('a'));
        expect(source.disconnect).not.toHaveBeenCalledWith(gains.get('b'));
        expect(docTrackIdsAtDisconnect).toEqual([['b']]);
        expect(inputTrack.stop).not.toHaveBeenCalled();

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'b' } });
        expect(docTrackIds()).toEqual([]);
        expect(liveTrackIds()).toEqual([]);
        expect(source.disconnect).toHaveBeenCalledWith(gains.get('b'));
        expect(inputTrack.stop).toHaveBeenCalledOnce();
        expect(docTrackIdsAtStop).toEqual([]);
        expect(docTrackIdsAtDisconnect.every((ids) => !ids.includes('a'))).toBe(true);
        expect(docTrackIdsAtDisconnect.slice(1).every((ids) => !ids.includes('b'))).toBe(true);
    });

    it.each(['abort', 'commit'] as const)(
        'settles direct removal runtime only after committed absence, terminal=%s',
        async (terminal) => {
            await startInputMonitoring('a', null);
            await startInputMonitoring('b', null);
            source.disconnect.mockClear();
            const subscription = watchRuntimeRemovalUnsubscribe();
            const transaction = runWithAutomergeStorageTransaction(undefined, () => removeTrack('a'));
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(docTrackIds()).toEqual(['a', 'b']);
                expect(liveTrackIds()).toEqual(['b']);
                expect(monitorOwners()).toEqual(['a', 'b']);
                expect(source.disconnect).not.toHaveBeenCalled();
                expect(engine.removeTrackStrip).not.toHaveBeenCalled();
                if (terminal === 'commit') {
                    transaction.commit();
                }
            } finally {
                transaction.abort();
                subscription.restore();
            }
            expect(subscription.stopped).toHaveBeenCalledOnce();
            expect(docTrackIds()).toEqual(terminal === 'commit' ? ['b'] : ['a', 'b']);
            expect(liveTrackIds()).toEqual(terminal === 'commit' ? ['b'] : ['a', 'b']);
            expect(monitorOwners()).toEqual(terminal === 'commit' ? ['b'] : ['a', 'b']);
            expect(engine.removeTrackStrip).toHaveBeenCalledTimes(terminal === 'commit' ? 1 : 0);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            if (terminal === 'abort') {
                // An aborted finalizer must not fire on a later removal's publication.
                await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
                expect(engine.removeTrackStrip).toHaveBeenCalledExactlyOnceWith('a');
                expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
            }
        }
    );

    it('preserves committed runtime while a refused direct write remains pending', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        removeTrack('a');
        refuseCommit = true;
        expect(() => flushAutomergeStorageWrites()).toThrow();
        refuseCommit = false;
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(liveTrackIds()).toEqual(['b']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(source.disconnect).not.toHaveBeenCalled();
        expect(engine.removeTrackStrip).not.toHaveBeenCalled();
        // Unscoped storage retains a refused write for retry; it has no Command abort.
        flushAutomergeStorageWrites();
        expect(docTrackIds()).toEqual(['b']);
        expect(engine.removeTrackStrip).toHaveBeenCalledExactlyOnceWith('a');
        expect(monitorOwners()).toEqual(['b']);
    });

    it('retires an outgoing direct runtime finalizer when a new root reuses the track identity', async () => {
        await startInputMonitoring('a', null);
        const subscription = watchRuntimeRemovalUnsubscribe();
        const transaction = runWithAutomergeStorageTransaction(undefined, () => removeTrack('a'));
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected visible state before replacing the root');
            }
            stopInputMonitoring();
            removeCrdtDoc('root');
            createCrdtDoc('root');
            trackStore.set({
                ...state,
                tracks: [
                    {
                        ...createTrack({ id: 'a', name: 'New owner', kind: 'audio', withoutDefaultDevice: true }),
                        inputMonitoring: 'on',
                    },
                ],
            });
            flushAutomergeStorageWrites();
            expect(subscription.stopped).toHaveBeenCalledOnce();
            const incomingGain = { id: 'incoming-gain-a' };
            const incomingSource = { connect: vi.fn(), disconnect: vi.fn() };
            const incomingTrack = { stop: vi.fn() };
            getUserMedia.mockResolvedValueOnce({ getTracks: () => [incomingTrack] });
            engine.createMediaStreamSource.mockReturnValueOnce(incomingSource);
            engine.ensureTrackStrip.mockReturnValueOnce({ gainNode: incomingGain });
            expect(await startInputMonitoring('a', null)).toBe(true);
            expect(monitorOwners()).toEqual(['a']);
            expect(incomingSource.connect).toHaveBeenCalledExactlyOnceWith(incomingGain);
            expect(inputMonitoringSession.captures.get(null)?.monitorEdges.get('a')?.destination).toBe(incomingGain);
            mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string; name: string }> } }>({
                id: 'root',
                changeFn: (document) => {
                    const incomingOwner = document.tracks.tracks[0];
                    if (!incomingOwner) {
                        throw new Error('Expected committed incoming owner before publishing its name');
                    }
                    expect(incomingOwner.id).toBe('a');
                    incomingOwner.name = 'Incoming owner after publication';
                },
            });
            expect(engine.removeTrackStrip).not.toHaveBeenCalled();
            expect(incomingSource.disconnect).not.toHaveBeenCalled();
            expect(incomingTrack.stop).not.toHaveBeenCalled();
            mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string }> } }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks.splice(0, 1);
                },
            });
            expect(engine.removeTrackStrip).not.toHaveBeenCalled();
            const incomingState = trackStore.value;
            if (!incomingState) {
                throw new Error('Expected incoming projection before publishing its removal');
            }
            // The controlled storage port does not project arbitrary raw mutations.
            trackStore.set({ ...incomingState, tracks: [] });
            expect(engine.removeTrackStrip).not.toHaveBeenCalled();
            expect(incomingTrack.stop).toHaveBeenCalledOnce();
        } finally {
            transaction.abort();
            subscription.restore();
        }
    });

    it.each([
        ['removeTrack', false],
        ['removeTrack', true],
        ['removeAllTracks', false],
        ['removeAllTracks', true],
        ['discardCreatedTrack', false],
        ['discardCreatedTrack', true],
        ['discardCreatedTracks', false],
        ['discardCreatedTracks', true],
    ] as const)('keeps successor root runtime after %s cleanup, ambiguous=%s', async (actionType, ambiguous) => {
        await startInputMonitoring('b', null);
        source.connect.mockClear();
        const outgoingRootIdentity = captureProjectRootIdentity();
        const successorGainA = { id: 'successor-gain-a' };
        const successorGainB = { id: 'successor-gain-b' };
        const successorStop = vi.fn();
        const successorStream = { getTracks: () => [{ stop: successorStop }] };
        const successorSource = { connect: vi.fn(), disconnect: vi.fn() };
        const removedEvent = emittedEvent;
        let successorOpenings: Promise<boolean>[] = [];
        let currentSource = source;
        const installSuccessor = () => {
            afterPublication = undefined;
            const committed = getCrdtDoc<Record<string, unknown>>('root');
            if (!committed) {
                throw new Error('Expected outgoing committed root');
            }
            const successorTracks = ['a', 'b'].map((id) => ({
                ...createTrack({ id, name: `Successor ${id}`, kind: 'audio', withoutDefaultDevice: true }),
                inputMonitoring: 'on' as const,
            }));
            const successor = change(clone(committed), (document) => {
                document.tracks = { tracks: successorTracks };
            });
            gains.set('a', successorGainA);
            gains.set('b', successorGainB);
            replaceCrdtDoc({ id: 'root', doc: successor });
            expect(captureProjectRootIdentity()).not.toBe(outgoingRootIdentity);
            const projected = trackStore.value;
            if (!projected) {
                throw new Error('Expected successor projection');
            }
            trackStore.set({ ...projected, tracks: successorTracks });
            getUserMedia.mockResolvedValueOnce(successorStream);
            engine.createMediaStreamSource.mockReturnValueOnce(successorSource);
            currentSource = successorSource;
            engine.removeTrackStrip.mockClear();
            engine.initializeTrackStripFromSnapshot.mockClear();
            setArrangementEventBus({ emit: removedEvent });
            successorOpenings = successorTracks.map((track) => startInputMonitoring(track.id, null));
        };
        function removalAction() {
            if (actionType === 'removeTrack') {
                return { type: 'removeTrack' as const, payload: { trackId: 'a' } };
            }
            if (actionType === 'removeAllTracks') {
                return { type: 'removeAllTracks' as const, payload: undefined };
            }
            if (actionType === 'discardCreatedTrack') {
                return { type: 'discardCreatedTrack' as const, payload: { trackId: 'a' } };
            }
            return { type: 'discardCreatedTracks' as const, payload: { trackIds: ['a', 'b'] } };
        }
        const action = removalAction();
        if (ambiguous) {
            afterPublication = installSuccessor;
            failAfterPublication = true;
            await expect(executeAppAction(action)).rejects.toMatchObject({ name: 'AppActionCommittedError' });
            failAfterPublication = false;
        } else {
            await executeAppAction(action, { onCommitted: installSuccessor });
        }
        expect(await Promise.all(successorOpenings)).toEqual([true, true]);
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(currentSource.connect).toHaveBeenCalledWith(successorGainA);
        expect(currentSource.connect).toHaveBeenCalledWith(successorGainB);
        expect(currentSource.disconnect).not.toHaveBeenCalledWith(successorGainA);
        expect(currentSource.disconnect).not.toHaveBeenCalledWith(successorGainB);
        expect(engine.removeTrackStrip).not.toHaveBeenCalled();
        expect(engine.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();
        expect(removedEvent).not.toHaveBeenCalled();
        expect(successorStop).not.toHaveBeenCalled();
        expect(inputTrack.stop).toHaveBeenCalledOnce();
    });

    it.each(['synchronous-disconnect', 'between-async-effects'] as const)(
        'retires every remaining removal effect after replacement during %s',
        async (boundary) => {
            const initial = trackStore.value;
            if (!initial) {
                throw new Error('Expected tracks before emitter calibration');
            }
            restoreTrackSnapshot({
                ...initial,
                tracks: [
                    ...initial.tracks,
                    createTrack({ id: 'c', name: 'Calibration', kind: 'audio', withoutDefaultDevice: true }),
                ],
            });
            flushAutomergeStorageWrites();
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'c' } });
            expect(emittedEvent).toHaveBeenCalledExactlyOnceWith('track.removed', { trackId: 'c' });
            emittedEvent.mockClear();
            engine.removeTrackStrip.mockClear();
            await startInputMonitoring('a', null);
            await startInputMonitoring('b', null);
            const successorGain = { id: 'successor-a' };
            const removedEvent = emittedEvent;
            const successorSource = { connect: vi.fn(), disconnect: vi.fn() };
            const successorStop = vi.fn();
            let successorOpening: Promise<boolean[]> | undefined;
            const outgoingGain = gains.get('a');
            const installSuccessor = () => {
                const committed = getCrdtDoc<Record<string, unknown>>('root');
                if (!committed) {
                    throw new Error('Expected committed root');
                }
                const successorId = boundary === 'between-async-effects' ? 'b' : 'a';
                const successorTrack = {
                    ...createTrack({
                        id: successorId,
                        name: 'Incoming owner',
                        kind: 'audio',
                        withoutDefaultDevice: true,
                    }),
                    inputMonitoring: 'on' as const,
                };
                const successor = change(clone(committed), (document) => {
                    const slot = document.tracks;
                    if (!slot || typeof slot !== 'object' || !('tracks' in slot) || !Array.isArray(slot.tracks)) {
                        throw new Error('Expected committed tracks');
                    }
                    const index = slot.tracks.findIndex((track: { id: string }) => track.id === successorId);
                    if (index !== -1) {
                        slot.tracks.splice(index, 1);
                    }
                    slot.tracks.unshift(successorTrack);
                });
                gains.set(successorId, successorGain);
                replaceCrdtDoc({ id: 'root', doc: successor });
                const projected = trackStore.value;
                if (!projected) {
                    throw new Error('Expected incoming projection');
                }
                const tracks = [successorTrack, ...projected.tracks.filter((track) => track.id !== successorId)];
                trackStore.set({ ...projected, tracks });
                engine.removeTrackStrip.mockClear();
                setArrangementEventBus({ emit: removedEvent });
                getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: successorStop }] });
                engine.createMediaStreamSource.mockReturnValueOnce(successorSource);
                successorOpening = Promise.all(tracks.map((track) => startInputMonitoring(track.id, null)));
            };
            if (boundary === 'synchronous-disconnect') {
                source.disconnect.mockImplementation((destination?: unknown) => {
                    connectedGains.delete(destination);
                    if (destination === outgoingGain) {
                        installSuccessor();
                    }
                });
            } else {
                engine.removeTrackStrip.mockImplementationOnce(() => queueMicrotask(installSuccessor));
            }
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
            expect(await successorOpening).toEqual(boundary === 'between-async-effects' ? [true] : [true, true]);
            expect(docTrackIds()).toEqual(boundary === 'between-async-effects' ? ['b'] : ['a', 'b']);
            expect(monitorOwners()).toEqual(boundary === 'between-async-effects' ? ['b'] : ['a', 'b']);
            expect(successorSource.connect).toHaveBeenCalledWith(successorGain);
            expect(successorSource.disconnect).not.toHaveBeenCalled();
            expect(engine.removeTrackStrip).not.toHaveBeenCalled();
            expect(removedEvent).not.toHaveBeenCalled();
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            expect(successorStop).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['removeTrack', 'before-cleanup'],
        ['removeTrack', 'between-effects'],
        ['removeAllTracks', 'before-cleanup'],
        ['removeAllTracks', 'between-effects'],
        ['discardCreatedTrack', 'before-cleanup'],
        ['discardCreatedTrack', 'between-effects'],
        ['discardCreatedTracks', 'before-cleanup'],
        ['discardCreatedTracks', 'between-effects'],
    ] as const)('preserves a collaborator-restored owner during %s at %s', async (type, boundary) => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        const saved = trackStore.value;
        const savedDocument = getCrdtDoc<{ tracks: { tracks: Array<ReturnType<typeof createTrack>> } }>('root');
        if (!saved || !savedDocument) {
            throw new Error('Expected original committed tracks');
        }
        const savedTracks = toJS(savedDocument).tracks.tracks;
        const savedA = savedTracks.find((track) => track.id === 'a');
        if (!savedA) {
            throw new Error('Expected original owner A');
        }
        const rootIdentity = captureProjectRootIdentity();
        const restoredA = { ...savedA, name: 'Collaborator A', gain: 0.37 };
        const restoredGain = { id: 'collaborator-gain-a' };
        const isBulk = type === 'removeAllTracks' || type === 'discardCreatedTracks';
        const restoredSource = { connect: vi.fn(), disconnect: vi.fn() };
        const restoredStop = vi.fn();
        const currentSource = isBulk ? restoredSource : source;
        let opening: Promise<boolean[]> | undefined;
        const restoreCollaborator = () => {
            const committed = getCrdtDoc<Record<string, unknown>>('root');
            if (!committed) {
                throw new Error('Expected committed deletion');
            }
            expect(docTrackIds()).not.toContain('a');
            const restored = change(clone(committed), (document) => {
                document.tracks = { tracks: [restoredA, ...savedTracks.filter((track) => track.id !== 'a')] };
            });
            replaceCrdtDocInLineage({ id: 'root', doc: restored });
            expect(captureProjectRootIdentity()).toBe(rootIdentity);
            gains.set('a', restoredGain);
            restoreTrackSnapshot({
                ...saved,
                tracks: [restoredA, ...saved.tracks.filter((track) => track.id !== 'a')],
            });
            flushAutomergeStorageWrites();
            projectTrackToLiveStrip({ trackId: 'a' });
            if (isBulk) {
                getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop: restoredStop }] });
                engine.createMediaStreamSource.mockReturnValueOnce(restoredSource);
                restoredSource.connect.mockImplementation((destination: unknown) => connectedGains.add(destination));
            }
            opening = Promise.all(['a', 'b'].map((id) => startInputMonitoring(id, null)));
            engine.removeTrackStrip.mockClear();
            emittedEvent.mockClear();
        };
        if (boundary === 'between-effects') {
            engine.removeTrackStrip.mockImplementationOnce(() => queueMicrotask(restoreCollaborator));
        }
        function removalAction() {
            if (type === 'removeAllTracks') {
                return { type, payload: undefined };
            }
            if (type === 'discardCreatedTracks') {
                return { type, payload: { trackIds: ['a', 'b'] } };
            }
            return { type, payload: { trackId: 'a' } };
        }
        const action = removalAction();
        await executeAppAction(action, boundary === 'before-cleanup' ? { onCommitted: restoreCollaborator } : {});
        expect(await opening).toEqual([true, true]);
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(liveTrackIds()).toEqual(['a', 'b']);
        expect(trackStore.value?.tracks.find((track) => track.id === 'a')).toMatchObject(restoredA);
        expect(engine.setTrackGain).toHaveBeenCalledWith('a', restoredA.gain);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(inputMonitoringSession.captures.get(null)?.monitorEdges.get('a')?.destination).toBe(restoredGain);
        expect(inputMonitoringSession.captures.get(null)?.monitorEdges.get('b')?.destination).toBe(gains.get('b'));
        expect(connectedGains.has(restoredGain)).toBe(true);
        expect(connectedGains.has(gains.get('b'))).toBe(true);
        expect(currentSource.disconnect).not.toHaveBeenCalledWith(restoredGain);
        expect(engine.removeTrackStrip).not.toHaveBeenCalled();
        expect(emittedEvent).not.toHaveBeenCalledWith('track.removed', { trackId: 'a' });
        expect(emittedEvent).not.toHaveBeenCalledWith('track.removed', { trackId: 'b' });
        expect(inputTrack.stop).toHaveBeenCalledTimes(isBulk ? 1 : 0);
        expect(restoredStop).not.toHaveBeenCalled();
        expect(getUserMedia).toHaveBeenCalledTimes(isBulk ? 2 : 1);
    });

    it('retains both owners after a refused bulk delete and releases both after commit', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        source.disconnect.mockClear();

        refuseCommit = true;
        await expect(executeAppAction({ type: 'removeAllTracks', payload: undefined })).rejects.toBe(commitRefusal);
        refuseCommit = false;
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(liveTrackIds()).toEqual(['a', 'b']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(source.disconnect).not.toHaveBeenCalled();
        expect(docTrackIdsAtDisconnect).toEqual([]);
        expect(inputTrack.stop).not.toHaveBeenCalled();

        await executeAppAction({ type: 'removeAllTracks', payload: undefined });
        expect(docTrackIds()).toEqual([]);
        expect(liveTrackIds()).toEqual([]);
        expect(monitorOwners()).toEqual([]);
        expect(source.disconnect).toHaveBeenCalledWith(gains.get('a'));
        expect(source.disconnect).toHaveBeenCalledWith(gains.get('b'));
        expect(inputTrack.stop).toHaveBeenCalledOnce();
        expect(docTrackIdsAtStop).toEqual([]);
        expect(docTrackIdsAtDisconnect).toEqual([[], [], []]);
    });

    it.each(['edge', 'source', 'both'] as const)(
        'stops the last committed owner even when %s disconnect fails',
        async (fault) => {
            await startInputMonitoring('a', null);
            const retainedCapture = inputMonitoringSession.captures.get(null);
            source.disconnect.mockImplementation((destination?: unknown) => {
                if (
                    (destination !== undefined && fault !== 'source') ||
                    (destination === undefined && fault !== 'edge')
                ) {
                    throw new Error('Monitor disconnect refused');
                }
                connectedGains.clear();
            });
            try {
                await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
                expect(docTrackIds()).toEqual(['b']);
                expect(liveTrackIds()).toEqual(['b']);
                expect(monitorOwners()).toEqual([]);
                expect(retainedCapture?.monitorEdges.size).toBe(0);
                expect(inputMonitoringSession.captures.size).toBe(0);
                expect(inputTrack.stop).toHaveBeenCalledOnce();
                expect(engine.removeTrackStrip).toHaveBeenCalledWith('a');
                expect(source.disconnect).toHaveBeenCalledWith();
                expect(connectedGains.size).toBe(fault === 'both' ? 1 : 0);
            } finally {
                source.disconnect.mockImplementation(() => connectedGains.clear());
            }
        }
    );

    it('preserves the shared survivor when the removed owner edge disconnect fails', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        const retainedCapture = inputMonitoringSession.captures.get(null);
        if (!retainedCapture) {
            throw new Error('Expected shared capture before removal');
        }
        source.disconnect.mockImplementation((destination?: unknown) => {
            if (destination === gains.get('a')) {
                throw new Error('Removed monitor edge disconnect refused');
            }
            if (destination === undefined) {
                connectedGains.clear();
            } else {
                connectedGains.delete(destination);
            }
        });
        try {
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
            expect(monitorOwners()).toEqual(['b']);
            expect([...retainedCapture.monitorEdges.keys()]).toEqual(['b']);
            expect(connectedGains.has(gains.get('b'))).toBe(true);
            expect(inputMonitoringSession.captures.get(null)).toBe(retainedCapture);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(engine.removeTrackStrip).toHaveBeenCalledWith('a');
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'b' } });
            expect(inputMonitoringSession.captures.size).toBe(0);
            expect(connectedGains.size).toBe(0);
            expect(inputTrack.stop).toHaveBeenCalledOnce();
        } finally {
            source.disconnect.mockImplementation(() => connectedGains.clear());
        }
    });

    it('moves a pending direct On survivor to the committed selected input before the old grant', async () => {
        const old = deferredGrant();
        const selected = deferredGrant();
        const selectedStop = vi.fn();
        const selectedStream = { getTracks: () => [{ stop: selectedStop }] };
        const selectedSource = { connect: vi.fn(), disconnect: vi.fn() };
        getUserMedia.mockReturnValueOnce(old.request).mockReturnValueOnce(selected.request);
        engine.createMediaStreamSource.mockImplementation((captured) =>
            captured === selectedStream ? selectedSource : source
        );
        const first = startInputMonitoring('a', null);
        const survivor = startInputMonitoring('b', null);
        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
        await executeAppAction({ type: 'setTrackInput', payload: { trackId: 'b', inputId: 'new-input' } });
        expect(
            getCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputId: string | null }> } }>('root')?.tracks.tracks
        ).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'b', inputId: 'new-input' })]));
        old.grant(stream);
        try {
            await first;
            await survivor;
            expect(source.connect).not.toHaveBeenCalled();
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            expect(inputMonitoringSession.trackKeys.get('b')).toBe('new-input');
            expect(inputMonitoringSession.captures.has(null)).toBe(false);
            expect(getUserMedia).toHaveBeenCalledTimes(2);
        } finally {
            selected.grant(selectedStream);
        }
        await vi.waitFor(() => expect(selectedSource.connect).toHaveBeenCalledWith(gains.get('b')));
        expect(selectedStop).not.toHaveBeenCalled();
        expect(monitorOwners()).toEqual(['b']);
        const selectedCapture = inputMonitoringSession.captures.get('new-input');
        if (!selectedCapture) {
            throw new Error('Expected the selected input capture');
        }
        expect([...selectedCapture.monitorEdges.keys()]).toEqual(['b']);
        expect(selectedCapture.monitorStream).toBe(selectedStream);
    });

    it('completes bulk Undo and later editing while both independent input grants remain pending', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before selecting independent inputs');
        }
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => ({ ...track, inputId: `mic-${track.id}` })),
        });
        flushAutomergeStorageWrites();
        await executeAppAction({ type: 'removeAllTracks', payload: undefined });
        const first = deferredGrant();
        const second = deferredGrant();
        const secondStop = vi.fn();
        const secondStream = { getTracks: () => [{ stop: secondStop }] };
        const secondSource = { connect: vi.fn(), disconnect: vi.fn() };
        getUserMedia.mockReturnValueOnce(first.request).mockReturnValueOnce(second.request);
        engine.createMediaStreamSource.mockImplementation((captured) =>
            captured === secondStream ? secondSource : source
        );
        let completed = false;
        const restoring = undo().then((result) => {
            completed = true;
            return result;
        });
        try {
            await vi.waitFor(() => {
                expect(getUserMedia).toHaveBeenCalledTimes(2);
                expect(completed).toBe(true);
            });
            expect(getUserMedia).toHaveBeenNthCalledWith(1, {
                audio: expect.objectContaining({ deviceId: { exact: 'mic-a' } }),
            });
            expect(getUserMedia).toHaveBeenNthCalledWith(2, {
                audio: expect.objectContaining({ deviceId: { exact: 'mic-b' } }),
            });
            expect(inputMonitoringSession.captures.size).toBe(0);
            expect(inputMonitoringSession.pendingRequests.size).toBe(2);
            expect(source.connect).not.toHaveBeenCalled();
            expect(secondSource.connect).not.toHaveBeenCalled();
            expect(await restoring).toEqual({ headConsumed: true });
            expect(docTrackIds()).toEqual(['a', 'b']);
            expect(liveTrackIds()).toEqual(['a', 'b']);
            expect(undoHistoryStore.value?.past).toEqual([]);
            const editing = executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
            await vi.waitFor(() => expect(docTrackIds()).toEqual(['b']));
            await editing;
            let laterHistoryCompleted = false;
            const laterUndo = undo().then((result) => {
                laterHistoryCompleted = true;
                return result;
            });
            await vi.waitFor(() => expect(laterHistoryCompleted).toBe(true));
            expect(await laterUndo).toEqual({ headConsumed: true });
            expect(docTrackIds()).toEqual(['a', 'b']);
            await redo();
            expect(docTrackIds()).toEqual(['b']);
            expect(monitorOwners()).toEqual(['b']);
        } finally {
            first.grant(stream);
            second.grant(secondStream);
            await restoring;
        }
        await vi.waitFor(() => expect(secondSource.connect).toHaveBeenCalledWith(gains.get('b')));
        expect(source.connect).not.toHaveBeenCalled();
        expect(inputTrack.stop).toHaveBeenCalledOnce();
        expect(secondStop).not.toHaveBeenCalled();
        expect([...inputMonitoringSession.captures.keys()]).toEqual(['mic-b']);
        const survivingCapture = inputMonitoringSession.captures.get('mic-b');
        if (!survivingCapture) {
            throw new Error('Expected the surviving independent input capture');
        }
        expect([...survivingCapture.monitorEdges.keys()]).toEqual(['b']);
    });

    it.each([
        ['removeTrack', false, false],
        ['removeTrack', false, true],
        ['removeAllTracks', false, false],
        ['removeAllTracks', false, true],
        ['removeTrack', true, false],
        ['removeTrack', true, true],
        ['removeAllTracks', true, false],
        ['removeAllTracks', true, true],
    ] as const)(
        'fences Undo effects after strip yield for %s, ambiguous=%s, sameLineage=%s',
        async (type, ambiguous, sameLineage) => {
            await executeAppAction(
                type === 'removeTrack' ? { type, payload: { trackId: 'a' } } : { type, payload: undefined }
            );
            const originalRoot = captureProjectRootIdentity();
            const pending = deferredGrant();
            getUserMedia.mockReturnValue(pending.request);
            let replaced = false;
            engine.initializeTrackStripFromSnapshot.mockImplementationOnce(() => {
                queueMicrotask(() => {
                    const committed = getCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputId: string | null }> } }>(
                        'root'
                    );
                    const state = trackStore.value;
                    if (!committed || !state) {
                        throw new Error('Expected published restored tracks');
                    }
                    const tracks = state.tracks.map((track) => ({ ...track, inputId: `current-${track.id}` }));
                    const next = change(clone(committed), (document) => {
                        for (const track of document.tracks.tracks) {
                            track.inputId = `current-${track.id}`;
                        }
                    });
                    if (sameLineage) {
                        replaceCrdtDocInLineage({ id: 'root', doc: next });
                    } else {
                        replaceCrdtDoc({ id: 'root', doc: next });
                    }
                    // The refusal belongs to the original restore commit, not this peer publication.
                    failAfterPublication = false;
                    restoreTrackSnapshot({ ...state, tracks });
                    flushAutomergeStorageWrites();
                    replaced = true;
                });
                return { acceptance: 'accepted', application: 'applied' };
            });
            failAfterPublication = ambiguous;
            try {
                if (ambiguous) {
                    await expect(undo()).rejects.toThrow();
                } else {
                    await expect(undo()).resolves.toEqual({ headConsumed: true });
                }
            } finally {
                failAfterPublication = false;
                pending.grant(stream);
            }
            expect(replaced).toBe(true);
            expect(captureProjectRootIdentity() === originalRoot).toBe(sameLineage);
            await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
            expect(docTrackIds()).toEqual(['a', 'b']);
            const restoredOwnerIds = type === 'removeTrack' ? ['a'] : ['a', 'b'];
            expect(getUserMedia).toHaveBeenCalledTimes(sameLineage ? restoredOwnerIds.length : 0);
            expect(monitorOwners()).toEqual(sameLineage ? restoredOwnerIds : []);
            expect(engine.initializeTrackStripFromSnapshot).toHaveBeenCalledTimes(
                sameLineage && type === 'removeAllTracks' ? 2 : 1
            );
            if (sameLineage) {
                expect(getUserMedia).toHaveBeenCalledWith({
                    audio: expect.objectContaining({ deviceId: { exact: 'current-a' } }),
                });
                expect(source.connect).toHaveBeenCalledWith(gains.get('a'));
            } else {
                expect(source.connect).not.toHaveBeenCalled();
                expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
            }
        }
    );

    it.each([false, true])(
        'fences a reusable pending On reader before selected input retarget, sameLineage=%s',
        async (sameLineage) => {
            const old = deferredGrant();
            const selected = deferredGrant();
            const selectedSource = { connect: vi.fn(), disconnect: vi.fn() };
            const selectedStop = vi.fn();
            const selectedStream = { getTracks: () => [{ stop: selectedStop }] };
            getUserMedia.mockReturnValueOnce(old.request).mockReturnValue(selected.request);
            engine.createMediaStreamSource.mockImplementation((captured) =>
                captured === selectedStream ? selectedSource : source
            );
            const opening = startInputMonitoring('a', null);
            await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
            const originalRoot = captureProjectRootIdentity();
            const committed = getCrdtDoc<Record<string, unknown>>('root');
            if (!committed) {
                throw new Error('Expected requesting root');
            }
            if (sameLineage) {
                replaceCrdtDocInLineage({ id: 'root', doc: clone(committed) });
            } else {
                replaceCrdtDoc({ id: 'root', doc: clone(committed) });
            }
            expect(captureProjectRootIdentity() === originalRoot).toBe(sameLineage);
            await executeAppAction({ type: 'setTrackInput', payload: { trackId: 'a', inputId: 'selected-input' } });
            old.grant(stream);
            expect(await opening).toBe(false);
            selected.grant(selectedStream);
            await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
            expect(getUserMedia).toHaveBeenCalledTimes(sameLineage ? 2 : 1);
            expect(source.connect).not.toHaveBeenCalled();
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            expect(monitorOwners()).toEqual(sameLineage ? ['a'] : []);
            if (sameLineage) {
                expect(selectedSource.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
                expect(inputMonitoringSession.trackKeys.get('a')).toBe('selected-input');
                expect(selectedStop).not.toHaveBeenCalled();
            } else {
                expect(selectedSource.connect).not.toHaveBeenCalled();
                expect(inputMonitoringSession.captures.size).toBe(0);
            }
        }
    );

    it('rejects a pending Undo rearm grant after the restored root is replaced', async () => {
        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
        const pending = deferredGrant();
        getUserMedia.mockReturnValueOnce(pending.request);
        const restoring = undo();
        await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
        expect(await restoring).toEqual({ headConsumed: true });
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(committedInputMonitoring('a')).toBe('on');
        const restoredRootIdentity = captureProjectRootIdentity();
        const restored = getCrdtDoc<Record<string, unknown>>('root');
        if (!restored) {
            throw new Error('Expected restored committed root');
        }
        replaceCrdtDoc({ id: 'root', doc: clone(restored) });
        expect(captureProjectRootIdentity()).not.toBe(restoredRootIdentity);
        engine.ensureTrackStrip.mockClear();
        source.connect.mockClear();

        pending.grant(stream);
        await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
        expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
        expect(source.connect).not.toHaveBeenCalledWith(gains.get('a'));
        expect(inputTrack.stop).toHaveBeenCalledOnce();
        expect(monitorOwners()).toEqual([]);
        expect(inputMonitoringSession.captures.has(null)).toBe(false);

        const successorStop = vi.fn();
        const successorStream = { getTracks: () => [{ stop: successorStop }] };
        const successorSource = { connect: vi.fn(), disconnect: vi.fn() };
        getUserMedia.mockResolvedValueOnce(successorStream);
        engine.createMediaStreamSource.mockReturnValueOnce(successorSource);
        await expect(Promise.all([startInputMonitoring('a', null), startInputMonitoring('b', null)])).resolves.toEqual([
            true,
            true,
        ]);
        expect(successorSource.connect).toHaveBeenCalledWith(gains.get('a'));
        expect(successorSource.connect).toHaveBeenCalledWith(gains.get('b'));
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(successorStop).not.toHaveBeenCalled();
    });

    it.each([
        ['removeTrack', 'audio'],
        ['removeAllTracks', 'audio'],
        ['removeTrack', 'midi'],
    ] as const)('restores committed On capture after real Command Undo of %s for %s tracks', async (type, kind) => {
        if (kind === 'midi') {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before changing their kind');
            }
            trackStore.set({ ...state, tracks: state.tracks.map((track) => ({ ...track, kind })) });
            flushAutomergeStorageWrites();
        }
        const restoredInputTrack = { stop: vi.fn() };
        const restoredStream = { getTracks: () => [restoredInputTrack] };
        const restoredSource = { connect: vi.fn(), disconnect: vi.fn() };
        const restoredConnect = type === 'removeTrack' ? source.connect : restoredSource.connect;
        if (type === 'removeAllTracks') {
            getUserMedia.mockResolvedValueOnce(stream).mockResolvedValueOnce(restoredStream);
            engine.createMediaStreamSource.mockImplementation((capturedStream) =>
                capturedStream === restoredStream ? restoredSource : source
            );
            restoredSource.connect.mockImplementation(() => {
                docTrackIdsAtConnect.push(docTrackIds());
            });
        }
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        const action = type === 'removeTrack' ? { type, payload: { trackId: 'a' } } : { type, payload: undefined };
        await executeAppAction(action);
        expect(monitorOwners()).toEqual(type === 'removeTrack' ? ['b'] : []);
        source.connect.mockClear();
        docTrackIdsAtConnect = [];

        await undo();

        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(liveTrackIds()).toEqual(['a', 'b']);
        expect(trackStore.value?.tracks.map((track) => track.inputMonitoring)).toEqual(['on', 'on']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(restoredConnect).toHaveBeenCalledWith(gains.get('a'));
        expect(docTrackIdsAtConnect.every((ids) => ids.includes('a') && ids.includes('b'))).toBe(true);
        expect(engine.initializeTrackStripFromSnapshot.mock.invocationCallOrder[0]).toBeLessThan(
            restoredConnect.mock.invocationCallOrder[0]!
        );
        expect(getUserMedia).toHaveBeenCalledTimes(type === 'removeTrack' ? 1 : 2);
        expect(inputTrack.stop).toHaveBeenCalledTimes(type === 'removeTrack' ? 0 : 1);
        if (type === 'removeTrack') {
            expect(source.connect).not.toHaveBeenCalledWith(gains.get('b'));
        } else {
            expect(restoredConnect).toHaveBeenCalledWith(gains.get('b'));
            expect(engine.createMediaStreamSource).toHaveBeenLastCalledWith(restoredStream);
            expect(restoredInputTrack.stop).not.toHaveBeenCalled();
        }
        expect(
            getCrdtDoc<{ tracks: { tracks: Array<{ inputMonitoring: string }> } }>('root')?.tracks.tracks.map(
                (track) => track.inputMonitoring
            )
        ).toEqual(['on', 'on']);
    });

    it('does not acquire capture for a refused restore or an isolated preview', async () => {
        await startInputMonitoring('a', null);
        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
        const entry = undoHistoryStore.value?.past.at(-1);
        if (!entry || entry.kind !== 'action' || entry.inverseAction?.type !== 'restoreTrack') {
            throw new Error('Expected the real track deletion inverse');
        }
        getUserMedia.mockClear();
        source.connect.mockClear();
        engine.initializeTrackStripFromSnapshot.mockClear();
        const document = getCrdtDoc('root');
        if (!document) {
            throw new Error('Expected committed document for preview');
        }
        const inverseAction = entry.inverseAction;
        const preview = createAutomergeStoragePreview(new Map([['root', document]]));
        try {
            preview.scope(() => {
                const result = getArrangementHandlers().restoreTrack.execute(inverseAction);
                expect(result).toMatchObject({ status: 'written' });
                expect(liveTrackIds()).toEqual(['a', 'b']);
            });
        } finally {
            preview.release();
        }
        expect(docTrackIds()).toEqual(['b']);
        expect(liveTrackIds()).toEqual(['b']);
        expect(getUserMedia).not.toHaveBeenCalled();
        expect(source.connect).not.toHaveBeenCalled();
        expect(engine.initializeTrackStripFromSnapshot).not.toHaveBeenCalled();

        refuseCommit = true;
        await expect(executeAppAction(entry.inverseAction)).rejects.toBe(commitRefusal);
        refuseCommit = false;
        expect(docTrackIds()).toEqual(['b']);
        expect(liveTrackIds()).toEqual(['b']);
        expect(monitorOwners()).toEqual([]);
        expect(getUserMedia).not.toHaveBeenCalled();
        expect(source.connect).not.toHaveBeenCalled();
    });

    it('rearms the actually published owner after an ambiguous restore commit', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
        const entry = undoHistoryStore.value?.past.at(-1);
        if (!entry || entry.kind !== 'action' || entry.inverseAction?.type !== 'restoreTrack') {
            throw new Error('Expected the real track deletion inverse');
        }
        source.connect.mockClear();
        failAfterPublication = true;
        await expect(executeAppAction(entry.inverseAction)).rejects.toThrow();
        failAfterPublication = false;
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(liveTrackIds()).toEqual(['a', 'b']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        expect(source.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        expect(inputTrack.stop).not.toHaveBeenCalled();
    });

    it.each([false, true])(
        'keeps restored truth and history completion when permission is denied, ambiguous=%s',
        async (ambiguous) => {
            await startInputMonitoring('a', null);
            await startInputMonitoring('b', null);
            await executeAppAction({ type: 'removeAllTracks', payload: undefined });
            getUserMedia.mockRejectedValue(new Error('Microphone denied'));

            failAfterPublication = ambiguous;
            if (ambiguous) {
                await expect(undo()).rejects.toThrow();
            } else {
                await expect(undo()).resolves.toEqual({ headConsumed: true });
            }
            failAfterPublication = false;
            await vi.waitFor(() => expect(monitorOwners()).toEqual([]));

            expect(docTrackIds()).toEqual(['a', 'b']);
            expect(liveTrackIds()).toEqual(['a', 'b']);
            expect(trackStore.value?.tracks.map((track) => track.inputMonitoring)).toEqual(['on', 'on']);
            expect(monitorOwners()).toEqual([]);
            expect(undoHistoryStore.value?.past).toEqual([]);
        }
    );

    it.each([false, true])(
        'does not admit optimistic On while restoring saved Off, ambiguous=%s',
        async (ambiguous) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected track state');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({ ...track, inputMonitoring: 'off' })),
            });
            flushAutomergeStorageWrites();
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
            expect(getUserMedia).not.toHaveBeenCalled();

            let abortOptimistic: (() => void) | undefined;
            engine.initializeTrackStripFromSnapshot.mockImplementationOnce(() => {
                const transaction = runWithAutomergeStorageTransaction(undefined, () => {
                    const live = trackStore.value;
                    if (!live) {
                        throw new Error('Expected restored track state');
                    }
                    trackStore.set({
                        ...live,
                        tracks: live.tracks.map((track) =>
                            track.id === 'a' ? { ...track, inputMonitoring: 'on' } : track
                        ),
                    });
                });
                if (transaction.status === 'threw') {
                    throw transaction.error;
                }
                abortOptimistic = transaction.abort;
                expect(getUserMedia).not.toHaveBeenCalled();
                return { acceptance: 'accepted', application: 'applied' };
            });

            let observedRequests = -1;
            let observedOwners: string[] = [];
            let observedConnections = -1;
            try {
                if (ambiguous) {
                    const entry = undoHistoryStore.value?.past.at(-1);
                    if (!entry || entry.kind !== 'action' || entry.inverseAction?.type !== 'restoreTrack') {
                        throw new Error('Expected the real track deletion inverse');
                    }
                    failAfterPublication = true;
                    await expect(executeAppAction(entry.inverseAction)).rejects.toThrow();
                    failAfterPublication = false;
                } else {
                    await undo();
                }
                observedRequests = getUserMedia.mock.calls.length;
                observedOwners = monitorOwners();
                observedConnections = source.connect.mock.calls.length;
            } finally {
                abortOptimistic?.();
            }

            const committedModes = getCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputMonitoring: string }> } }>(
                'root'
            )?.tracks.tracks;
            expect(committedModes?.find((track) => track.id === 'a')?.inputMonitoring).toBe('off');
            expect(observedConnections).toBe(0);
            expect(observedOwners).toEqual([]);
            expect(observedRequests).toBe(0);
        }
    );

    it('reads the current committed input after restored strip effects', async () => {
        await executeAppAction({ type: 'removeAllTracks', payload: undefined });
        engine.initializeTrackStripFromSnapshot.mockImplementationOnce(() => {
            mutateCrdtDoc({
                id: 'root',
                changeFn: (document) => {
                    const slot = document.tracks;
                    if (!slot || typeof slot !== 'object' || !('tracks' in slot) || !Array.isArray(slot.tracks)) {
                        throw new Error('Expected restored tracks');
                    }
                    const track = slot.tracks.find((candidate: { id: string }) => candidate.id === 'a');
                    if (!track) {
                        throw new Error('Expected restored owner A');
                    }
                    track.inputId = 'committed-input';
                },
            });
            return { acceptance: 'accepted', application: 'applied' };
        });

        await undo();

        expect(getUserMedia).toHaveBeenCalledWith({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                channelCount: { ideal: 2 },
                deviceId: { exact: 'committed-input' },
            },
        });
        expect(inputMonitoringSession.trackKeys.get('a')).toBe('committed-input');
        expect(source.connect).toHaveBeenCalledWith(gains.get('a'));
        expect(docTrackIds()).toEqual(['a', 'b']);
    });

    it.each([
        ['off', false],
        ['input', false],
        ['delete', false],
        ['kind', false],
        ['off', true],
        ['input', true],
        ['delete', true],
        ['kind', true],
    ] as const)(
        'fences a pending restored grant after committed %s changes, ambiguous=%s',
        async (change, ambiguous) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before restoring pending owner');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => (track.id === 'b' ? { ...track, inputMonitoring: 'off' } : track)),
            });
            flushAutomergeStorageWrites();
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
            const pending = deferredGrant();
            const successor = deferredGrant();
            const selectedStop = vi.fn();
            const selectedStream = { getTracks: () => [{ stop: selectedStop }] };
            const selectedSource = { connect: vi.fn(), disconnect: vi.fn() };
            engine.createMediaStreamSource.mockImplementation((captured) =>
                captured === selectedStream ? selectedSource : source
            );
            let requested: (() => void) | undefined;
            const requestStarted = new Promise<void>((resolve) => {
                requested = resolve;
            });
            getUserMedia
                .mockImplementationOnce(() => {
                    requested?.();
                    return pending.request;
                })
                .mockReturnValue(successor.request);
            failAfterPublication = ambiguous;
            const restore = undo();
            if (ambiguous) {
                await Promise.all([
                    requestStarted,
                    expect(restore).rejects.toMatchObject({ name: 'AppActionCommittedError' }),
                ]);
            } else {
                await Promise.all([requestStarted, expect(restore).resolves.toEqual({ headConsumed: true })]);
            }
            failAfterPublication = false;
            expect(monitorOwners()).toEqual(['a']);
            mutateCrdtDoc({
                id: 'root',
                changeFn: (document) => {
                    const slot = document.tracks;
                    if (!slot || typeof slot !== 'object' || !('tracks' in slot) || !Array.isArray(slot.tracks)) {
                        throw new Error('Expected restored tracks');
                    }
                    if (change === 'delete') {
                        const index = slot.tracks.findIndex((track: { id: string }) => track.id === 'a');
                        if (index !== -1) {
                            slot.tracks.splice(index, 1);
                        }
                        return;
                    }
                    for (const track of slot.tracks) {
                        if (change === 'off') {
                            track.inputMonitoring = 'off';
                        } else if (change === 'kind') {
                            track.kind = 'vca';
                        } else {
                            track.inputId = 'new-input';
                        }
                    }
                },
            });
            pending.grant(stream);
            await vi.waitFor(() => expect(inputTrack.stop).toHaveBeenCalledOnce());
            expect(monitorOwners()).toEqual(change === 'input' ? ['a'] : []);
            expect(source.connect).not.toHaveBeenCalledWith(gains.get('a'));
            expect(docTrackIds()).toEqual(change === 'delete' ? ['b'] : ['a', 'b']);
            expect(engine.createMediaStreamSource).not.toHaveBeenCalled();
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            if (change === 'input') {
                expect(inputMonitoringSession.trackKeys.get('a')).toBe('new-input');
                expect(getUserMedia).toHaveBeenCalledTimes(2);
                successor.grant(selectedStream);
                await vi.waitFor(() => expect(selectedSource.connect).toHaveBeenCalledWith(gains.get('a')));
                expect(selectedStop).not.toHaveBeenCalled();
            }
        }
    );

    it.each([false, true])(
        'fences the old restored grant and preserves the selected input while sharing capture, deleteSurvivor=%s',
        async (deleteSurvivor) => {
            await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
            const pending = deferredGrant();
            const successor = deferredGrant();
            const selectedStop = vi.fn();
            const selectedStream = { getTracks: () => [{ stop: selectedStop }] };
            const selectedSource = { connect: vi.fn(), disconnect: vi.fn() };
            engine.createMediaStreamSource.mockImplementation((captured) =>
                captured === selectedStream ? selectedSource : source
            );
            getUserMedia.mockReturnValueOnce(pending.request).mockReturnValue(successor.request);
            const survivorStart = startInputMonitoring('b', null);
            const restore = undo();
            await vi.waitFor(() => expect(monitorOwners()).toEqual(['a', 'b']));
            expect(getUserMedia).toHaveBeenCalledOnce();
            mutateCrdtDoc({
                id: 'root',
                changeFn: (document) => {
                    const slot = document.tracks;
                    if (!slot || typeof slot !== 'object' || !('tracks' in slot) || !Array.isArray(slot.tracks)) {
                        throw new Error('Expected restored tracks');
                    }
                    const track = slot.tracks.find((candidate: { id: string }) => candidate.id === 'a');
                    if (!track) {
                        throw new Error('Expected restored owner A');
                    }
                    track.inputId = 'new-input';
                },
            });
            if (deleteSurvivor) {
                await executeAppAction({ type: 'removeTrack', payload: { trackId: 'b' } });
            }
            pending.grant(stream);
            await restore;
            expect(await survivorStart).toBe(!deleteSurvivor);
            expect(monitorOwners()).toEqual(deleteSurvivor ? ['a'] : ['a', 'b']);
            expect(inputMonitoringSession.trackKeys.get('a')).toBe('new-input');
            expect(getUserMedia).toHaveBeenCalledTimes(2);
            expect(source.connect).not.toHaveBeenCalledWith(gains.get('a'));
            expect(inputTrack.stop).toHaveBeenCalledTimes(deleteSurvivor ? 1 : 0);
            expect(docTrackIds()).toEqual(deleteSurvivor ? ['a'] : ['a', 'b']);
            if (deleteSurvivor) {
                expect(engine.createMediaStreamSource).not.toHaveBeenCalled();
            } else {
                expect(source.connect).toHaveBeenCalledExactlyOnceWith(gains.get('b'));
            }
            successor.grant(selectedStream);
            await vi.waitFor(() => expect(selectedSource.connect).toHaveBeenCalledWith(gains.get('a')));
            expect(selectedStop).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['on', false],
        ['on', true],
        ['auto', false],
        ['auto', true],
    ] as const)(
        'retires obsolete committed input while the %s owner is optimistically absent, shared=%s',
        async (mode, shared) => {
            if (mode === 'auto') {
                const state = trackStore.value;
                if (!state) {
                    throw new Error('Expected tracks before Auto admission');
                }
                restoreTrackSnapshot({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'a' ? { ...track, armed: true, inputMonitoring: 'auto' } : track
                    ),
                });
                flushAutomergeStorageWrites();
            }
            await startInputMonitoring('a', null);
            if (shared) {
                await startInputMonitoring('b', null);
            }
            const oldCapture = inputMonitoringSession.captures.get(null);
            const selected = deferredGrant();
            const selectedStop = vi.fn();
            const selectedStream = { getTracks: () => [{ stop: selectedStop }] };
            const selectedSource = { connect: vi.fn(), disconnect: vi.fn() };
            getUserMedia.mockReturnValueOnce(selected.request);
            engine.createMediaStreamSource.mockReturnValueOnce(selectedSource);
            const transaction = runWithAutomergeStorageTransaction(undefined, () =>
                getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
            );
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(liveTrackIds()).toEqual(['b']);
                expect(docTrackIds()).toEqual(['a', 'b']);
                expect(monitorOwners()).toEqual(shared ? ['a', 'b'] : ['a']);
                engine.ensureTrackStrip.mockClear();
                source.connect.mockClear();
                source.disconnect.mockClear();
                changeCommittedInput('new-input');
                expect(liveTrackIds()).toEqual(['b']);
                expect(inputMonitoringSession.trackKeys.has('a')).toBe(false);
                expect(source.disconnect).toHaveBeenCalledWith(gains.get('a'));
                expect(connectedGains.has(gains.get('a'))).toBe(false);
                expect(connectedGains.has(gains.get('b'))).toBe(shared);
                expect(inputTrack.stop).toHaveBeenCalledTimes(shared ? 0 : 1);
                expect(inputMonitoringSession.captures.get(null)).toBe(shared ? oldCapture : undefined);
                expect(monitorOwners()).toEqual(shared ? ['b'] : []);
                expect(getUserMedia).toHaveBeenCalledOnce();
                expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
                expect(source.connect).not.toHaveBeenCalled();
            } finally {
                transaction.abort();
            }
            await vi.waitFor(() => expect(inputMonitoringSession.trackKeys.get('a')).toBe('new-input'));
            expect(liveTrackIds()).toEqual(['a', 'b']);
            expect(getUserMedia).toHaveBeenLastCalledWith({
                audio: expect.objectContaining({ deviceId: { exact: 'new-input' } }),
            });
            expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
            expect(selectedSource.connect).not.toHaveBeenCalled();
            selected.grant(selectedStream);
            await vi.waitFor(() => expect(selectedSource.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a')));
            expect(inputMonitoringSession.trackKeys.get('a')).toBe('new-input');
            expect(source.connect).not.toHaveBeenCalledWith(gains.get('a'));
            expect(selectedStop).not.toHaveBeenCalled();
            expect(inputTrack.stop).toHaveBeenCalledTimes(shared ? 0 : 1);
            expect(connectedGains.has(gains.get('b'))).toBe(shared);
        }
    );

    it('retires a hidden On owner after a committed selector change before its shared-input removal commits', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        const oldCapture = inputMonitoringSession.captures.get(null);
        expect(oldCapture).toBeDefined();
        expect(connectedGains).toEqual(new Set([gains.get('a'), gains.get('b')]));

        const transaction = runWithAutomergeStorageTransaction(undefined, () =>
            getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
        );
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            expect(liveTrackIds()).toEqual(['b']);
            expect(docTrackIds()).toEqual(['a', 'b']);
            expect(monitorOwners()).toEqual(['a', 'b']);
            expect(inputMonitoringSession.trackKeys.get('a')).toBe(null);
            expect(inputMonitoringSession.captures.get(null)).toBe(oldCapture);

            engine.ensureTrackStrip.mockClear();
            source.connect.mockClear();
            source.disconnect.mockClear();
            changeCommittedInput('replacement-input');

            expect(
                getCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputId: string | null }> } }>(
                    'root'
                )?.tracks.tracks.find((track) => track.id === 'a')?.inputId
            ).toBe('replacement-input');
            expect(liveTrackIds()).toEqual(['b']);
            expect(monitorOwners()).toEqual(['b']);
            expect(inputMonitoringSession.trackKeys.has('a')).toBe(false);
            expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
            expect(connectedGains).toEqual(new Set([gains.get('b')]));
            expect(inputMonitoringSession.captures.get(null)).toBe(oldCapture);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledOnce();
            expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
            expect(source.connect).not.toHaveBeenCalled();

            transaction.commit();
        } finally {
            transaction.abort();
        }

        expect(docTrackIds()).toEqual(['b']);
        expect(liveTrackIds()).toEqual(['b']);
        expect(monitorOwners()).toEqual(['b']);
        expect(inputMonitoringSession.trackKeys.has('a')).toBe(false);
        expect(inputMonitoringSession.captures.get(null)).toBe(oldCapture);
        expect(connectedGains).toEqual(new Set([gains.get('b')]));
        expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
        expect(source.connect).not.toHaveBeenCalled();
        expect(inputTrack.stop).not.toHaveBeenCalled();
        expect(getUserMedia).toHaveBeenCalledOnce();
        expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
    });

    it.each([
        ['on', 'eligible'],
        ['on', 'off'],
        ['on', 'visible-off'],
        ['on', 'kind'],
        ['on', 'root'],
        ['auto', 'eligible'],
        ['auto', 'off'],
        ['auto', 'disarm'],
    ] as const)(
        'settles an obsolete hidden %s grant only for current %s authority and keeps history available',
        async (mode, authority) => {
            const old = deferredGrant();
            const selected = deferredGrant();
            const selectedStop = vi.fn();
            const selectedStream = { getTracks: () => [{ stop: selectedStop }] };
            const selectedSource = { connect: vi.fn(), disconnect: vi.fn() };
            getUserMedia.mockReturnValueOnce(old.request).mockReturnValueOnce(selected.request);
            if (mode === 'auto') {
                const state = trackStore.value;
                if (!state) {
                    throw new Error('Expected tracks before Auto admission');
                }
                restoreTrackSnapshot({
                    ...state,
                    tracks: state.tracks.map((track) =>
                        track.id === 'a' ? { ...track, armed: true, inputMonitoring: 'auto' } : track
                    ),
                });
                flushAutomergeStorageWrites();
            }
            const opening = startInputMonitoring('a', null);
            const transaction = runWithAutomergeStorageTransaction(undefined, () =>
                getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
            );
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(liveTrackIds()).toEqual(['b']);
                expect(docTrackIds()).toEqual(['a', 'b']);
                changeCommittedInput('new-input');
                expect(monitorOwners()).toEqual([]);
                expect(getUserMedia).toHaveBeenCalledOnce();
                if (authority === 'root') {
                    const outgoing = getCrdtDoc('root');
                    if (!outgoing) {
                        throw new Error('Expected the requesting root');
                    }
                    const rootIdentity = captureProjectRootIdentity();
                    replaceCrdtDoc({ id: 'root', doc: clone(outgoing) });
                    expect(captureProjectRootIdentity()).not.toBe(rootIdentity);
                } else if (authority !== 'eligible') {
                    mutateCrdtDoc<{
                        tracks: {
                            tracks: Array<{ id: string; inputMonitoring: string; kind: string; armed: boolean }>;
                        };
                    }>({
                        id: 'root',
                        changeFn: (document) => {
                            const track = document.tracks.tracks.find((track) => track.id === 'a');
                            if (!track) {
                                throw new Error('Expected committed hidden owner');
                            }
                            if (authority === 'off') {
                                track.inputMonitoring = 'off';
                            } else if (authority === 'visible-off') {
                                track.inputMonitoring = 'auto';
                                track.armed = false;
                            } else if (authority === 'kind') {
                                track.kind = 'vca';
                            } else {
                                track.armed = false;
                            }
                        },
                    });
                }
                old.grant(stream);
                expect(await opening).toBe(false);
                expect(inputMonitoringSession.pendingRequests.size).toBe(0);
                expect(inputMonitoringSession.captures.size).toBe(0);
                expect(monitorOwners()).toEqual([]);
                expect(inputTrack.stop).toHaveBeenCalledOnce();
                expect(engine.createMediaStreamSource).not.toHaveBeenCalled();
                expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
                expect(source.connect).not.toHaveBeenCalled();
            } finally {
                transaction.abort();
            }
            expect(liveTrackIds()).toEqual(['a', 'b']);
            if (authority !== 'eligible') {
                transportStore.set({ ...defaultTransportState, isPlaying: true });
                transportStore.set(defaultTransportState);
                expect(getUserMedia).toHaveBeenCalledOnce();
                expect(monitorOwners()).toEqual([]);
                expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
                if (authority === 'root') {
                    return;
                }
                if (authority === 'visible-off') {
                    mutateCrdtDoc<{
                        tracks: { tracks: Array<{ id: string; inputMonitoring: string }> };
                    }>({
                        id: 'root',
                        changeFn: (document) => {
                            const track = document.tracks.tracks.find((track) => track.id === 'a');
                            if (!track) {
                                throw new Error('Expected returned owner before committed Off');
                            }
                            track.inputMonitoring = 'off';
                        },
                    });
                    expect(committedInputMonitoring('a')).toBe('off');
                    expect(liveTrackIds()).toEqual(['a', 'b']);
                    expect(getUserMedia).toHaveBeenCalledOnce();
                    expect(monitorOwners()).toEqual([]);
                }
                mutateCrdtDoc<{
                    tracks: { tracks: Array<{ id: string; inputMonitoring: string; kind: string; armed: boolean }> };
                }>({
                    id: 'root',
                    changeFn: (document) => {
                        const track = document.tracks.tracks.find((track) => track.id === 'a');
                        if (!track) {
                            throw new Error('Expected committed owner before eligible restoration');
                        }
                        track.inputMonitoring = mode;
                        track.kind = 'audio';
                        track.armed = true;
                    },
                });
                if ((authority === 'off' && mode === 'on') || authority === 'visible-off') {
                    expect(committedInputMonitoring('a')).toBe('on');
                    expect(getUserMedia).toHaveBeenCalledOnce();
                    expect(inputMonitoringSession.pendingRequests.size).toBe(0);
                    expect(inputMonitoringSession.captures.size).toBe(0);
                    expect(monitorOwners()).toEqual([]);
                    expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
                    await rearmCommittedTrackInputMonitoring('a');
                } else if (authority === 'kind') {
                    await rearmCommittedTrackInputMonitoring('a');
                }
            }
            expect(inputMonitoringSession.trackKeys.get('a')).toBe('new-input');
            expect(getUserMedia).toHaveBeenCalledTimes(2);
            expect(getUserMedia).toHaveBeenLastCalledWith({
                audio: expect.objectContaining({ deviceId: { exact: 'new-input' } }),
            });
            expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
            await executeAppAction({ type: 'setTrackInput', payload: { trackId: 'b', inputId: 'history-input' } });
            expect(undoHistoryStore.value?.past).toHaveLength(1);
            await expect(undo()).resolves.toEqual({ headConsumed: true });
            expect(undoHistoryStore.value?.past).toEqual([]);
            expect(inputMonitoringSession.pendingRequests.has('new-input')).toBe(true);
            expect(inputMonitoringSession.trackKeys.get('a')).toBe('new-input');
            expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
            engine.createMediaStreamSource.mockReturnValueOnce(selectedSource);
            selected.grant(selectedStream);
            await vi.waitFor(() => expect(selectedSource.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a')));
            expect(source.connect).not.toHaveBeenCalled();
            expect(selectedStop).not.toHaveBeenCalled();
            expect(inputTrack.stop).toHaveBeenCalledOnce();
        }
    );

    it.each([null, 'direct-input'])(
        'rearms the original explicit capture key %s when the hidden selector changes back before its old grant settles',
        async (captureInputId) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before explicit input admission');
            }
            restoreTrackSnapshot({
                ...state,
                tracks: state.tracks.map((track) =>
                    track.id === 'a' ? { ...track, inputId: 'selector-input' } : track
                ),
            });
            flushAutomergeStorageWrites();
            const old = deferredGrant();
            const selected = deferredGrant();
            getUserMedia.mockReturnValueOnce(old.request).mockReturnValueOnce(selected.request);
            const opening = startInputMonitoring('a', captureInputId);
            const transaction = runWithAutomergeStorageTransaction(undefined, () =>
                getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
            );
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                changeCommittedInput('other-input');
                expect(monitorOwners()).toEqual([]);
                changeCommittedInput('selector-input');
                expect(monitorOwners()).toEqual([]);
                expect(getUserMedia).toHaveBeenCalledOnce();
                old.grant(stream);
                expect(await opening).toBe(false);
                expect(inputTrack.stop).toHaveBeenCalledOnce();
                expect(engine.createMediaStreamSource).not.toHaveBeenCalled();
                expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
            } finally {
                transaction.abort();
            }
            expect(inputMonitoringSession.trackKeys.get('a')).toBe(captureInputId);
            expect(getUserMedia).toHaveBeenCalledTimes(2);
            const expectedAudio: MediaTrackConstraints = {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                channelCount: { ideal: 2 },
            };
            if (captureInputId !== null) {
                expectedAudio.deviceId = { exact: captureInputId };
            }
            expect(getUserMedia).toHaveBeenLastCalledWith({ audio: expectedAudio });
            const selectedStop = vi.fn();
            selected.grant({ getTracks: () => [{ stop: selectedStop }] });
            await vi.waitFor(() => expect(source.connect).toHaveBeenCalledExactlyOnceWith(gains.get('a')));
            expect(inputMonitoringSession.trackKeys.get('a')).toBe(captureInputId);
            expect(selectedStop).not.toHaveBeenCalled();
        }
    );

    it.each(['direct', 'restored'] as const)(
        'retains a granted %s On owner through optimistic deletion and reconnects after abort',
        async (route) => {
            const pending = deferredGrant();
            getUserMedia.mockReturnValue(pending.request);
            let opening: Promise<boolean> | undefined;
            if (route === 'restored') {
                await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
                await undo();
            } else {
                opening = startInputMonitoring('a', null);
            }
            expect(monitorOwners()).toEqual(['a']);
            const transaction = runWithAutomergeStorageTransaction(undefined, () =>
                getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
            );
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(liveTrackIds()).toEqual(['b']);
                expect(docTrackIds()).toEqual(['a', 'b']);
                engine.ensureTrackStrip.mockClear();
                source.connect.mockClear();
                pending.grant(stream);
                await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
                if (opening) {
                    expect(await opening).toBe(true);
                }
                expect(monitorOwners()).toEqual(['a']);
                expect(inputTrack.stop).not.toHaveBeenCalled();
                expect(source.connect).not.toHaveBeenCalled();
                expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
            } finally {
                transaction.abort();
            }
            await vi.waitFor(() => expect(source.connect).toHaveBeenCalledWith(gains.get('a')));
            expect(docTrackIds()).toEqual(['a', 'b']);
            expect(liveTrackIds()).toEqual(['a', 'b']);
            expect(monitorOwners()).toEqual(['a']);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledOnce();
        }
    );

    it('does not reconnect or recreate a deleted strip when permission arrives after commit', async () => {
        const pending = deferredGrant();
        getUserMedia.mockReturnValue(pending.request);
        const starting = startInputMonitoring('a', null);

        await executeAppAction({ type: 'removeTrack', payload: { trackId: 'a' } });
        expect(docTrackIds()).toEqual(['b']);
        expect(monitorOwners()).toEqual([]);
        pending.grant(stream);

        expect(await starting).toBe(false);
        expect(engine.ensureTrackStrip).not.toHaveBeenCalled();
        expect(engine.createMediaStreamSource).not.toHaveBeenCalled();
        expect(inputTrack.stop).toHaveBeenCalledOnce();
    });

    it.each(['removeTrack', 'removeAllTracks'] as const)(
        'keeps the subscribed Auto capture after a refused %s',
        async (type) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks before Auto admission');
            }
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({ ...track, armed: true, inputMonitoring: 'auto' })),
            });
            flushAutomergeStorageWrites();
            await startInputMonitoring('a', null);
            await startInputMonitoring('b', null);
            expect(getUserMedia).toHaveBeenCalledTimes(1);
            source.disconnect.mockClear();
            docTrackIdsAtDisconnect = [];

            refuseCommit = true;
            const action = type === 'removeTrack' ? { type, payload: { trackId: 'a' } } : { type, payload: undefined };
            await expect(executeAppAction(action)).rejects.toBe(commitRefusal);
            refuseCommit = false;

            expect(docTrackIds()).toEqual(['a', 'b']);
            expect(liveTrackIds()).toEqual(['a', 'b']);
            expect(monitorOwners()).toEqual(['a', 'b']);
            expect(source.disconnect).not.toHaveBeenCalled();
            expect(docTrackIdsAtDisconnect).toEqual([]);
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledTimes(1);
        }
    );

    it('keeps a pending Auto capture after an optimistic removal aborts', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected tracks before Auto admission');
        }
        const pending = deferredGrant();
        getUserMedia.mockReturnValueOnce(pending.request);
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                armed: track.id === 'a',
                inputMonitoring: track.id === 'a' ? 'auto' : 'off',
            })),
        });
        flushAutomergeStorageWrites();
        await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
        expect(monitorOwners()).toEqual(['a']);

        const transaction = runWithAutomergeStorageTransaction(undefined, () =>
            getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
        );
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        try {
            expect(liveTrackIds()).toEqual(['b']);
            expect(docTrackIds()).toEqual(['a', 'b']);
            pending.grant(stream);
            await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
            expect(monitorOwners()).toEqual(['a']);
            expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
            expect(source.connect).not.toHaveBeenCalled();
        } finally {
            transaction.abort();
        }

        await vi.waitFor(() => expect(monitorOwners()).toEqual(['a']));
        await vi.waitFor(() => expect(source.connect).toHaveBeenCalledWith(gains.get('a')));
        expect(inputTrack.stop).not.toHaveBeenCalled();
        expect(getUserMedia).toHaveBeenCalledOnce();
    });

    it.each(['delete', 'off', 'input', 'disarm', 'kind', 'playing'] as const)(
        'fences a pending Auto grant when committed %s authority changes during absence',
        async (changeKind) => {
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected tracks');
            }
            const pending = deferredGrant();
            getUserMedia.mockReturnValueOnce(pending.request);
            trackStore.set({
                ...state,
                tracks: state.tracks.map((track) => ({
                    ...track,
                    armed: track.id === 'a',
                    inputMonitoring: track.id === 'a' ? 'auto' : 'off',
                })),
            });
            flushAutomergeStorageWrites();
            await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
            const transaction = runWithAutomergeStorageTransaction(undefined, () =>
                getArrangementHandlers().removeTrack.execute({ type: 'removeTrack', payload: { trackId: 'a' } })
            );
            if (transaction.status === 'threw') {
                throw transaction.error;
            }
            try {
                expect(liveTrackIds()).toEqual(['b']);
                if (changeKind === 'playing') {
                    transportStore.set({ ...defaultTransportState, isPlaying: true });
                } else {
                    mutateCrdtDoc<{
                        tracks: {
                            tracks: Array<{
                                id: string;
                                inputMonitoring: string;
                                inputId: string | null;
                                armed: boolean;
                                kind: string;
                            }>;
                        };
                    }>({
                        id: 'root',
                        changeFn: (document) => {
                            const track = document.tracks.tracks[0];
                            if (!track) {
                                throw new Error('Expected committed track before authority change');
                            }
                            if (changeKind === 'delete') {
                                document.tracks.tracks.splice(0, 1);
                            } else if (changeKind === 'off') {
                                track.inputMonitoring = 'off';
                            } else if (changeKind === 'input') {
                                track.inputId = 'other-input';
                            } else if (changeKind === 'disarm') {
                                track.armed = false;
                            } else {
                                track.kind = 'midi';
                            }
                        },
                    });
                }
                pending.grant(stream);
                await vi.waitFor(() => expect(inputMonitoringSession.pendingRequests.size).toBe(0));
                expect(monitorOwners()).toEqual([]);
                expect(inputTrack.stop).toHaveBeenCalledOnce();
                expect(engine.ensureTrackStrip).not.toHaveBeenCalledWith('a');
                expect(source.connect).not.toHaveBeenCalled();
                // A later eligible rollback may acquire the newly selected input, using a distinct stream.
                getUserMedia.mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] });
            } finally {
                transaction.abort();
            }
        }
    );

    it('preserves an unflushed direct On through an unrelated owned track publication', async () => {
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected track state');
        }
        trackStore.set({ ...state, tracks: state.tracks.map((track) => ({ ...track, inputMonitoring: 'off' })) });
        flushAutomergeStorageWrites();
        const transaction = runWithAutomergeStorageTransaction(undefined, () => {
            trackStore.set({ ...state, tracks: state.tracks.map((track) => ({ ...track, inputMonitoring: 'on' })) });
            const starting = startInputMonitoring('a', null);
            trackStore.update(
                (current) =>
                    current && {
                        ...current,
                        tracks: current.tracks.map((track) =>
                            track.id === 'b' ? { ...track, name: 'Renamed B' } : track
                        ),
                    }
            );
            return starting;
        });
        if (transaction.status === 'threw') {
            throw transaction.error;
        }
        expect(
            getCrdtDoc<{ tracks: { tracks: Array<{ id: string; inputMonitoring: string }> } }>(
                'root'
            )?.tracks.tracks.find((track) => track.id === 'a')?.inputMonitoring
        ).toBe('off');

        expect(await transaction.value).toBe(true);
        expect(source.disconnect).not.toHaveBeenCalled();
        expect(inputTrack.stop).not.toHaveBeenCalled();
        transaction.commit();

        expect(monitorOwners()).toEqual(['a']);
        expect(source.disconnect).not.toHaveBeenCalled();
        expect(inputTrack.stop).not.toHaveBeenCalled();
        expect(getUserMedia).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
        'settles committed absence independently of projection notification, disposed=%s',
        async (disposed) => {
            await startInputMonitoring('a', null);
            await startInputMonitoring('b', null);
            const state = trackStore.value;
            if (!state) {
                throw new Error('Expected track state');
            }
            // The visible removal arrives first; its committed owner still vetoes teardown.
            trackStore.set({ ...state, tracks: state.tracks.filter((track) => track.id !== 'a') });
            expect(source.disconnect).not.toHaveBeenCalled();
            expect(docTrackIds()).toEqual(['a', 'b']);
            if (disposed) {
                unsubscribe?.();
                unsubscribe = undefined;
            }
            // No store hydration or notification accompanies this actual committed-root event.
            mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string }> } }>({
                id: 'root',
                changeFn: (document) => {
                    const index = document.tracks.tracks.findIndex((track) => track.id === 'a');
                    if (index < 0) {
                        throw new Error('Expected committed owner A before removal');
                    }
                    document.tracks.tracks.splice(index, 1);
                },
            });

            expect(docTrackIds()).toEqual(['b']);
            if (disposed) {
                expect(source.disconnect).not.toHaveBeenCalled();
                expect(monitorOwners()).toEqual(['a', 'b']);
            } else {
                expect(source.disconnect).toHaveBeenCalledExactlyOnceWith(gains.get('a'));
                expect(docTrackIdsAtDisconnect).toEqual([['b']]);
                expect(monitorOwners()).toEqual(['b']);
            }
            expect(inputTrack.stop).not.toHaveBeenCalled();
            expect(getUserMedia).toHaveBeenCalledTimes(1);
        }
    );

    it('reclaims all deleted owners when first edge disconnect refuses', async () => {
        await startInputMonitoring('a', null);
        await startInputMonitoring('b', null);
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected track state');
        }
        trackStore.set({ ...state, tracks: [] });
        expect(docTrackIds()).toEqual(['a', 'b']);
        expect(monitorOwners()).toEqual(['a', 'b']);
        source.disconnect.mockImplementation((destination?: unknown) => {
            if (destination === gains.get('a')) {
                throw new Error('First owner edge disconnect refused');
            }
            if (destination === undefined) {
                connectedGains.clear();
            } else {
                connectedGains.delete(destination);
            }
        });
        const warnings = vi.spyOn(logger, 'warn');
        try {
            mutateCrdtDoc<{ tracks: { tracks: Array<{ id: string }> } }>({
                id: 'root',
                changeFn: (document) => {
                    document.tracks.tracks.splice(0, 2);
                },
            });
            expect(docTrackIds()).toEqual([]);
            expect(monitorOwners()).toEqual([]);
            expect(inputMonitoringSession.captures.size).toBe(0);
            expect(inputTrack.stop).toHaveBeenCalledOnce();
            expect(warnings).toHaveBeenCalledWith(
                '[AutomergeRepository] Listener error:',
                expect.objectContaining({ message: 'First owner edge disconnect refused' })
            );
        } finally {
            warnings.mockRestore();
            source.disconnect.mockImplementation(() => connectedGains.clear());
        }
    });
});
