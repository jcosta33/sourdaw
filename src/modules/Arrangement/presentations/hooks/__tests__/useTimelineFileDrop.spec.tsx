import { renderHook, act, waitFor, render, fireEvent } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { useTimelineFileDrop } from '../useTimelineFileDrop';

type TrackStoreSubscribe = (typeof import('../../../stores/trackStore'))['trackStore']['subscribe'];
type TimelineDropTrack = {
    id: string;
    kind: string;
    clips?: Array<{ id: string }>;
};
type TimelineDropTrackState = {
    tracks: TimelineDropTrack[];
    selectedTrackId?: string | null;
};

const mocks = vi.hoisted(() => {
    const trackStoreValue: { value: TimelineDropTrackState } = {
        value: { tracks: [], selectedTrackId: null },
    };
    return {
        hitTestTrack: vi.fn(),
        trackStoreValue,
        buildTimelineRenderModel: vi.fn(),
        notifyUser: vi.fn(),
        getAssetTransfer: vi.fn(),
        decodeAudioFile: vi.fn(),
        discardDecodedAudioFile: vi.fn(),
        discardDecodedAudioFileIfCurrent: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        resolveDroppedSampleFile: vi.fn(),
        ensureFactorySampleBuffer: vi.fn(),
        rememberLibraryAssetMapping: vi.fn(),
        resolveMappedLibraryAssetCandidate: vi.fn(),
        stageClipAudioAsset: vi.fn(),
        executeAddDeviceAction: vi.fn(),
        executeAppAction: vi.fn(),
        executeAppActionBatch: vi.fn(),
        importMidiFile: vi.fn(),
    };
});
const projectEpoch = vi.hoisted(() => {
    let epoch = 0;
    let latest: { isCurrent: () => boolean } | null = null;
    const makeAuthority = () => {
        const capturedEpoch = epoch;
        return { isCurrent: () => epoch === capturedEpoch };
    };
    return {
        advance: () => {
            epoch += 1;
        },
        capture: vi.fn(() => {
            latest = makeAuthority();
            return latest;
        }),
        currentAuthority: makeAuthority,
        latest: () => latest,
        reset: () => {
            epoch = 0;
            latest = null;
        },
    };
});

vi.mock('../../../useCases/timelineInteractions/hitTestClip/hitTestTrack', () => ({
    hitTestTrack: mocks.hitTestTrack,
}));

vi.mock('../../../stores/trackStore', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
        subscribe: vi.fn<TrackStoreSubscribe>((_callback) => () => {}),
    },
}));

vi.mock('#/modules/SampleLibrary/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/SampleLibrary/useCases')>()),
    ensureFactorySampleBuffer: mocks.ensureFactorySampleBuffer,
    resolveDroppedSampleFile: mocks.resolveDroppedSampleFile,
    rememberLibraryAssetMapping: mocks.rememberLibraryAssetMapping,
    resolveMappedLibraryAssetCandidate: mocks.resolveMappedLibraryAssetCandidate,
}));

vi.mock('../../../useCases/buildTimelineRenderModel', () => ({
    buildTimelineRenderModel: mocks.buildTimelineRenderModel,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('#/modules/Collaboration/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    getAssetTransfer: mocks.getAssetTransfer,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    decodeAudioFile: mocks.decodeAudioFile,
    discardDecodedAudioFile: mocks.discardDecodedAudioFile,
    discardDecodedAudioFileIfCurrent: mocks.discardDecodedAudioFileIfCurrent,
    getCachedAudioBuffer: mocks.getCachedAudioBuffer,
    restoreUnpinnedAudioBuffersFromIdb: vi.fn().mockResolvedValue({
        absentIds: [],
        initiallyUncachedIds: [],
        restoredBuffers: new Map<string, AudioBuffer>(),
        release: vi.fn(),
    }),
}));

vi.mock('#/modules/Project/useCases', () => ({
    captureProjectTransitionAuthority: projectEpoch.capture,
}));

vi.mock('../../../useCases/clip/stageClipAudioAsset', () => ({
    stageClipAudioAsset: async (...args: unknown[]) => {
        const staged = await mocks.stageClipAudioAsset(...args);
        if (!staged) {
            return null;
        }
        const owner = mocks.getAssetTransfer();
        return {
            ...staged,
            getRefusal: () => null,
            release: () => owner?.releaseStagedAsset(staged.leaseId),
            promote: () => owner?.promoteStagedAsset(staged.leaseId),
        };
    },
}));

vi.mock('../../../useCases/device/executeAddDeviceAction', () => ({
    executeAddDeviceAction: mocks.executeAddDeviceAction,
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    getExecutableAppActionEffect: vi.fn(() => null),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppAction: mocks.executeAppAction,
    executeAppActionBatch: mocks.executeAppActionBatch,
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    readUndoEntryForInverse: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    isAppActionCommittedError: vi.fn(() => false),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
}));

// #4618 — every drop write lands as a registered action inside a batch; the
// mocks read the dispatched actions back instead of asserting on use cases.
type BatchAction = { type: string; payload: Record<string, unknown> };

const batchActions = (): BatchAction[] =>
    mocks.executeAppActionBatch.mock.calls.flatMap((call) => call[0] as BatchAction[]);

const batchPayload = (type: string): Record<string, unknown> => {
    const action = batchActions().find((candidate) => candidate.type === type);
    if (!action) {
        throw new Error(`no ${type} action was dispatched in a drop batch`);
    }
    return action.payload;
};

function decodedAudio(id: string, duration: number) {
    const buffer = { duration };
    mocks.getCachedAudioBuffer.mockImplementation(({ bufferId }: { bufferId: string }) => {
        if (bufferId === id) {
            return buffer;
        }
        return null;
    });
    return { id, buffer };
}

vi.mock('../../../useCases/importMidiFile', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    importMidiFile: mocks.importMidiFile,
}));

describe('useTimelineFileDrop', () => {
    const getCanvasCoords = vi.fn().mockReturnValue({ x: 100, y: 100 });
    const getBeatFromX = vi.fn().mockReturnValue(10);

    beforeEach(() => {
        vi.clearAllMocks();
        for (const mock of Object.values(mocks)) {
            if (typeof mock === 'function') {
                mock.mockReset();
            }
        }
        projectEpoch.reset();
        mocks.buildTimelineRenderModel.mockReturnValue({ tempo: 120 });
        mocks.getAssetTransfer.mockReturnValue({
            stageLocalAsset: vi.fn().mockResolvedValue({ hash: 'hash', leaseId: 'lease' }),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn().mockReturnValue(true),
        });
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };
        // Default: nothing in the buffer cache → drops take the file-read/decode path.
        mocks.getCachedAudioBuffer.mockReturnValue(null);
        // Default: no stager registered → cached drops place clips without an
        // assetHash, exactly as an unregistered composition root would.
        mocks.stageClipAudioAsset.mockResolvedValue(null);
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'unresolved' });
        // Default: the dropped sample is not a factory sample.
        mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'not-factory' });
        mocks.rememberLibraryAssetMapping.mockResolvedValue(true);
        mocks.resolveMappedLibraryAssetCandidate.mockResolvedValue(null);
        mocks.executeAddDeviceAction.mockResolvedValue({ status: 'applied', deviceId: 'device-1' });
        mocks.executeAppAction.mockResolvedValue(undefined);
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'committed', actions: [] });
        mocks.importMidiFile.mockResolvedValue('completed');
    });

    it('handles plugin drop', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-plugin') {
                        return JSON.stringify({ name: 'SuperFilter', id: 'p1' });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.executeAddDeviceAction).toHaveBeenCalledWith('t1', 'p1');
        });
    });

    // The drag payload carries both, and the command receives the stable id.
    // Catalog names are unique, but the id is the key a device is stored under.
    it('adds the dropped plugin by id', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-plugin') {
                        return JSON.stringify({ name: 'Wideband De-esser', id: 'faust-de-esser' });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.executeAddDeviceAction).toHaveBeenCalledWith('t1', 'faust-de-esser');
        });
    });

    it('handles sample drop by creating a new track if needed', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-sample') {
                        return JSON.stringify({
                            name: 'Kick',
                            id: 's1',
                            path: 'kick.wav',
                            libraryRootId: 'root1',
                            durationSeconds: 2,
                        });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue(null);
        const file = new File(['audio'], 'kick.wav', { type: 'audio/wav' });
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('buf1', 2));

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            const addTrackAction = batchActions().find((candidate) => candidate.type === 'addTrack');
            expect(addTrackAction?.payload).toEqual(expect.objectContaining({ name: 'Kick', kind: 'audio' }));
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({
                    trackId: addTrackAction?.payload.id,
                    name: 'Kick',
                    type: 'audio',
                })
            );
        });
    });

    // Regression (risk #4): a factory sample dragged onto the timeline carries
    // no file handle and its root is the handle-less 'browser' shim with an empty
    // rootRef, so neither the native nor the browser decode branch fires. Its
    // decoded AudioBuffer already lives in audioBufferCache under the sample id;
    // the drop must resolve audioBufferId from the cache so the clip is audible in
    // playback/export instead of silent (audioBufferId === undefined).
    it('resolves a factory clip audioBufferId from the buffer cache (no handle, no decode)', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        // Buffer present in the cache keyed by the sample id.
        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 2 });

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Kick',
                              id: 'factory-kick',
                              path: 'drums/kick.factory',
                              libraryRootId: 'factory',
                          })
                        : '',
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue(null);

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({ name: 'Kick', type: 'audio', audioBufferId: 'factory-kick' })
            );
        });
        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'factory-kick' });
        // The cache short-circuit must skip the file decode path entirely.
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
    });

    function factoryKickDrop() {
        return {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Kick',
                              id: 'factory-kick',
                              path: 'drums/kick.factory',
                              libraryRootId: 'factory',
                          })
                        : '',
                files: [],
            },
        };
    }

    it('places an evicted factory sample once the library obtains its buffer', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        const factoryBuffer = { duration: 2 };
        mocks.getCachedAudioBuffer.mockReturnValueOnce(null).mockReturnValue(factoryBuffer);
        mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'resolved', buffer: factoryBuffer });
        mocks.hitTestTrack.mockReturnValue(null);

        await act(async () => {
            await result.current.handleFileDrop(factoryKickDrop() as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({ name: 'Kick', type: 'audio', audioBufferId: 'factory-kick' })
            );
        });
        expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledExactlyOnceWith({ sampleId: 'factory-kick' });
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
    });

    it('explains and places nothing when no source can supply a factory sample buffer', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        mocks.ensureFactorySampleBuffer.mockResolvedValue({ status: 'unavailable' });
        mocks.hitTestTrack.mockReturnValue(null);

        await act(async () => {
            await result.current.handleFileDrop(factoryKickDrop() as any);
        });

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Could not access "Kick" — audio buffer is not available.',
            'error'
        );
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
    });

    it('says nothing and places nothing when a project switch outruns an unavailable factory buffer', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        let settleBuffer: (result: { status: 'unavailable' }) => void = () => undefined;
        mocks.ensureFactorySampleBuffer.mockReturnValue(
            new Promise((resolve) => {
                settleBuffer = resolve;
            })
        );
        mocks.hitTestTrack.mockReturnValue(null);

        let drop: Promise<void> = Promise.resolve();
        await act(async () => {
            drop = result.current.handleFileDrop(factoryKickDrop() as any);
        });
        await waitFor(() => {
            expect(mocks.ensureFactorySampleBuffer).toHaveBeenCalledExactlyOnceWith({ sampleId: 'factory-kick' });
        });
        projectEpoch.advance();

        await act(async () => {
            settleBuffer({ status: 'unavailable' });
            await drop;
        });

        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
    });

    // #3759 — a cached sample has no file to stage, so the drop must register
    // the cached PCM itself: the clip carries the staged hash a peer requests
    // the bytes with, and the lease is promoted once the clip commits.
    it('stages a cached sample and binds the staged hash before placing the clip', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 2 });
        mocks.stageClipAudioAsset.mockResolvedValue({ hash: 'staged-hash', leaseId: 'staged-lease' });

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample' ? JSON.stringify({ name: 'Kick', id: 'factory-kick' }) : '',
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({
                    name: 'Kick',
                    type: 'audio',
                    audioBufferId: 'factory-kick',
                    assetHash: 'staged-hash',
                })
            );
        });
        expect(mocks.stageClipAudioAsset).toHaveBeenCalledWith(expect.objectContaining({ duration: 2 }), 'Kick');
        expect(mocks.getAssetTransfer().promoteStagedAsset).toHaveBeenCalledWith('staged-lease');
    });

    it('releases a cached sample staging lease when the clip is rejected', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 2 });
        mocks.stageClipAudioAsset.mockResolvedValue({ hash: 'staged-hash', leaseId: 'staged-lease' });
        mocks.executeAppActionBatch.mockResolvedValue({
            status: 'conflicted',
            reason: 'the clip write was refused',
            actions: [],
        });

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample' ? JSON.stringify({ name: 'Kick', id: 'factory-kick' }) : '',
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.getAssetTransfer().releaseStagedAsset).toHaveBeenCalledWith('staged-lease');
        });
        expect(mocks.getAssetTransfer().promoteStagedAsset).not.toHaveBeenCalled();
    });

    it('refuses a cached sample drop whose staged registration fails instead of publishing an unhashed clip', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 2 });
        mocks.stageClipAudioAsset.mockRejectedValue(new Error('stage failed'));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample' ? JSON.stringify({ name: 'Kick', id: 'factory-kick' }) : '',
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                expect.stringContaining('asset registration failed'),
                'error'
            );
        });
    });

    it('resolves an imported sample clip from the buffer cache using audioBufferId and scales duration to project tempo', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 4.0 });

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Four seconds',
                              id: 'user-audio-1',
                              duration: '4.0s',
                              audioBufferId: 'audio-1',
                              durationSeconds: 4.0,
                          })
                        : '',
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue(null);

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({
                    trackId: expect.any(String),
                    name: 'Four seconds',
                    type: 'audio',
                    audioBufferId: 'audio-1',
                    startBeat: 10,
                    endBeat: 18,
                })
            );
        });
        expect(mocks.getCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'audio-1' });
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
    });

    it('notifies user with error and creates no clip when dropped sample has no cached buffer and missing file path', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue(null);

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Missing Buffer',
                              id: 'user-audio-missing',
                              duration: '4.0s',
                              audioBufferId: 'audio-missing',
                              durationSeconds: 4.0,
                          })
                        : '',
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue(null);

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Could not access "Missing Buffer" — audio buffer is not available.',
                'error'
            );
        });
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
    });

    it('reads a native-root sample through the SampleLibrary resolver before decoding', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        const file = new File(['audio'], 'kick.wav', { type: 'audio/wav' });
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'desktop', file });
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('buf-native', 2));
        mocks.hitTestTrack.mockReturnValue(null);

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Kick',
                              id: 'native-kick',
                              path: 'Drums/Kick.wav',
                              libraryRootId: 'root1',
                          })
                        : '',
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.resolveDroppedSampleFile).toHaveBeenCalledWith({
                libraryRootId: 'root1',
                relativePath: 'Drums/Kick.wav',
                fallbackName: 'Kick',
            });
        });
        expect(mocks.decodeAudioFile).toHaveBeenCalledWith(
            file,
            expect.objectContaining({ retain: expect.any(Function), release: expect.any(Function) }),
            expect.objectContaining({ shouldContinue: expect.any(Function) })
        );
        expect(batchPayload('addClip')).toEqual(
            expect.objectContaining({
                trackId: expect.any(String),
                name: 'Kick',
                type: 'audio',
                audioBufferId: 'buf-native',
                assetHash: 'hash',
            })
        );
        const transfer = mocks.getAssetTransfer.mock.results[0]?.value;
        expect(transfer.promoteStagedAsset).toHaveBeenCalledOnce();
        expect(transfer.releaseStagedAsset).not.toHaveBeenCalled();
    });

    it('resolves a browser-root sample through the SampleLibrary resolver before decoding', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        const file = new File(['audio'], 'clap.wav', { type: 'audio/wav' });
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('buf-browser', 1.5));
        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Clap',
                              id: 'browser-clap',
                              path: 'Drums/Clap.wav',
                              libraryRootId: 'root-browser',
                          })
                        : '',
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.resolveDroppedSampleFile).toHaveBeenCalledWith({
                libraryRootId: 'root-browser',
                relativePath: 'Drums/Clap.wav',
                fallbackName: 'Clap',
            });
        });
        expect(mocks.decodeAudioFile).toHaveBeenCalledWith(
            file,
            expect.objectContaining({ retain: expect.any(Function), release: expect.any(Function) }),
            expect.objectContaining({ shouldContinue: expect.any(Function) })
        );
        expect(batchPayload('addClip')).toEqual(
            expect.objectContaining({
                trackId: 't1',
                name: 'Clap',
                type: 'audio',
                audioBufferId: 'buf-browser',
                assetHash: 'hash',
            })
        );
    });

    it('retains the drop-time selected track while a library file resolves', async () => {
        const file = new File(['audio'], 'clap.wav', { type: 'audio/wav' });
        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = {
            tracks: [
                { id: 't1', kind: 'audio' },
                { id: 't2', kind: 'audio' },
            ],
            selectedTrackId: 't1',
        };
        mocks.resolveDroppedSampleFile.mockImplementationOnce(async () => {
            mocks.trackStoreValue.value = {
                tracks: [
                    { id: 't1', kind: 'audio' },
                    { id: 't2', kind: 'audio' },
                ],
                selectedTrackId: 't2',
            };
            return { status: 'resolved', provider: 'browser', file };
        });
        mocks.decodeAudioFile.mockResolvedValueOnce(decodedAudio('buf-browser', 1));
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  name: 'Clap',
                                  id: 'browser-clap',
                                  path: 'Drums/Clap.wav',
                                  libraryRootId: 'root-browser',
                              })
                            : '',
                    files: [],
                },
            } as any);
        });

        expect(batchPayload('addClip')).toEqual(expect.objectContaining({ trackId: 't1' }));
        expect(batchActions().map((candidate) => candidate.payload)).not.toContainEqual(
            expect.objectContaining({ trackId: 't2' })
        );
    });

    it('cancels a library import when its captured target disappears', async () => {
        const file = new File(['audio'], 'gone.wav', { type: 'audio/wav' });
        const transfer = {
            stageLocalAsset: vi.fn(async () => {
                mocks.trackStoreValue.value = {
                    tracks: [{ id: 'successor-track', kind: 'audio', clips: [{ id: 'successor-clip' }] }],
                    selectedTrackId: 'successor-track',
                };
                return { hash: 'gone-hash', leaseId: 'gone-lease' };
            }),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn(),
        };
        mocks.getAssetTransfer.mockReturnValue(transfer);
        mocks.hitTestTrack.mockReturnValue('captured-track');
        mocks.trackStoreValue.value = {
            tracks: [{ id: 'captured-track', kind: 'audio', clips: [] }],
            selectedTrackId: 'captured-track',
        };
        mocks.resolveDroppedSampleFile.mockResolvedValueOnce({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockResolvedValueOnce(decodedAudio('gone-buffer', 1));
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  name: 'Gone',
                                  id: 'gone-sample',
                                  path: 'gone.wav',
                                  libraryRootId: 'root-browser',
                              })
                            : '',
                    files: [],
                },
            } as any);
        });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(transfer.releaseStagedAsset).toHaveBeenCalledWith('gone-lease');
        expect(mocks.discardDecodedAudioFileIfCurrent).toHaveBeenCalledWith(
            'gone-buffer',
            expect.objectContaining({ duration: 1 })
        );
        expect(mocks.trackStoreValue.value.tracks[0]?.clips).toEqual([{ id: 'successor-clip' }]);
    });

    it('aborts a decoded library import when asset staging fails', async () => {
        const file = new File(['audio'], 'unstaged.wav', { type: 'audio/wav' });
        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };
        mocks.resolveDroppedSampleFile.mockResolvedValueOnce({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockResolvedValueOnce(decodedAudio('unstaged-buffer', 1));
        mocks.getAssetTransfer.mockReturnValueOnce({
            stageLocalAsset: vi.fn().mockRejectedValue(new Error('AssetTransfer is disposed')),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn(),
        });
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  name: 'Unstaged',
                                  id: 'unstaged-sample',
                                  path: 'unstaged.wav',
                                  libraryRootId: 'root-browser',
                              })
                            : '',
                    files: [],
                },
            } as any);
        });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.discardDecodedAudioFileIfCurrent).toHaveBeenCalledWith(
            'unstaged-buffer',
            expect.objectContaining({ duration: 1 })
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Failed to import "Unstaged" — asset registration failed',
            'error'
        );
    });

    it('silently cleans a decoded library import when stale staging fails', async () => {
        const file = new File(['audio'], 'stale-stage.wav', { type: 'audio/wav' });
        mocks.hitTestTrack.mockReturnValue('same-track');
        mocks.trackStoreValue.value = {
            tracks: [{ id: 'same-track', kind: 'audio', clips: [{ id: 'successor-clip' }] }],
            selectedTrackId: 'same-track',
        };
        mocks.resolveDroppedSampleFile.mockResolvedValueOnce({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockResolvedValueOnce(decodedAudio('stale-stage-buffer', 1));
        mocks.getAssetTransfer.mockReturnValueOnce({
            stageLocalAsset: vi.fn(async () => {
                projectEpoch.advance();
                throw new Error('AssetTransfer is disposed');
            }),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn(),
        });
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  name: 'Stale stage',
                                  id: 'stale-stage-sample',
                                  path: 'stale-stage.wav',
                                  libraryRootId: 'root-browser',
                              })
                            : '',
                    files: [],
                },
            } as any);
        });

        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(projectEpoch.currentAuthority().isCurrent()).toBe(true);
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.discardDecodedAudioFileIfCurrent).toHaveBeenCalledWith(
            'stale-stage-buffer',
            expect.objectContaining({ duration: 1 })
        );
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(mocks.trackStoreValue.value.tracks[0]?.clips).toEqual([{ id: 'successor-clip' }]);

        const successorFile = new File(['audio'], 'successor.wav', { type: 'audio/wav' });
        mocks.resolveDroppedSampleFile.mockResolvedValueOnce({
            status: 'resolved',
            provider: 'browser',
            file: successorFile,
        });
        mocks.decodeAudioFile.mockResolvedValueOnce(decodedAudio('successor-buffer', 1));
        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  name: 'Successor',
                                  id: 'successor-sample',
                                  path: 'successor.wav',
                                  libraryRootId: 'root-browser',
                              })
                            : '',
                    files: [],
                },
            } as any);
        });

        expect(projectEpoch.latest()?.isCurrent()).toBe(true);
        expect(batchPayload('addClip')).toEqual(
            expect.objectContaining({
                trackId: 'same-track',
                audioBufferId: 'successor-buffer',
                name: 'Successor',
            })
        );
    });

    // Regression (#3756): a failed import must leave the timeline unchanged —
    // the pre-fix flow warned and still placed a permanently silent clip (and
    // sometimes a new track) after a read or decode rejection.
    it('aborts a library drop when the sample file cannot be read', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        mocks.resolveDroppedSampleFile.mockRejectedValue(new Error('file handle revoked'));

        // No eligible track: the pre-fix flow created one before the read failed.
        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Kick',
                              id: 'unreadable-kick',
                              path: 'Drums/Kick.wav',
                              libraryRootId: 'root-native',
                          })
                        : '',
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Could not access "Kick" — the file may have moved or folder permissions were revoked.',
                'error'
            );
        });
        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('aborts a library drop when the resolver cannot resolve the sample root', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'unresolved' });

        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Kick',
                              id: 'rootless-kick',
                              path: 'Drums/Kick.wav',
                              libraryRootId: 'gone-root',
                          })
                        : '',
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Could not access "Kick" — its library folder is no longer available.',
                'error'
            );
        });
        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('aborts a native-root library drop when the sample cannot be decoded', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        const file = new File(['not-audio'], 'broken.wav', { type: 'audio/wav' });
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'desktop', file });
        mocks.decodeAudioFile.mockRejectedValue(new Error('decode failed'));

        // No eligible track: the pre-fix flow created one before decoding failed.
        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Broken Kick',
                              id: 'native-broken-kick',
                              path: 'Drums/Broken Kick.wav',
                              libraryRootId: 'root-native',
                          })
                        : '',
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"Broken Kick" could not be decoded — the file may be DRM-protected or corrupt.',
                'error'
            );
        });
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('aborts a browser-root library drop onto an existing track when the sample cannot be decoded', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        const file = new File(['not-audio'], 'broken.wav', { type: 'audio/wav' });
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockRejectedValue(new Error('decode failed'));
        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-sample'
                        ? JSON.stringify({
                              name: 'Broken Clap',
                              id: 'browser-broken-clap',
                              path: 'Drums/Broken Clap.wav',
                              libraryRootId: 'root-browser',
                          })
                        : '',
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                '"Broken Clap" could not be decoded — the file may be DRM-protected or corrupt.',
                'error'
            );
        });
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('keeps a forwarded MIDI continuation bound to its drop epoch', async () => {
        mocks.importMidiFile.mockImplementationOnce(async (_file, options) => {
            expect(options.shouldContinue()).toBe(true);
            projectEpoch.advance();
            expect(options.shouldContinue()).toBe(false);
            return 'superseded';
        });
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockFile = new File(['MThd\x00\x00\x00\x06\x00\x01\x00\x01\x00\x80'], 'song.mid', { type: 'audio/midi' });
        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: () => '',
                files: [mockFile],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        expect(mocks.importMidiFile).toHaveBeenCalledTimes(1);
        const originalOptions = mocks.importMidiFile.mock.calls[0]?.[1];
        expect(originalOptions?.shouldContinue()).toBe(false);

        const successorFile = new File(['MThd'], 'successor.mid', { type: 'audio/midi' });
        mocks.importMidiFile.mockResolvedValueOnce('completed');
        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: { getData: () => '', files: [successorFile] },
            } as any);
        });

        const successorOptions = mocks.importMidiFile.mock.calls[1]?.[1];
        expect(successorOptions?.shouldContinue()).toBe(true);
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    // Regression (#35-new): a malformed AI-render payload with a non-finite
    // durationSeconds previously produced a NaN clip span that addClip silently
    // rejected — a no-op drop with no feedback. The drop must now surface an
    // error and never call addClip.
    it('rejects an AI-render drop with a non-finite duration and notifies the user', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-ai-render') {
                        // durationSeconds is missing → NaN duration downstream.
                        return JSON.stringify({ name: 'Pad', bufferId: 'buf-ai' });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.any(String), 'error');
        });
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    // Regression (#35-new): a structurally broken sample payload must surface an
    // error instead of being swallowed by a silent catch.
    it('rejects a malformed sample drop and notifies the user', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-sample') {
                        // Missing required string fields (id/path/libraryRootId).
                        return JSON.stringify({ name: 'Broken' });
                    }
                    return '';
                },
                files: [],
            },
        };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.any(String), 'error');
        });
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it('places a valid AI-render drop as a clip', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-ai-render') {
                        return JSON.stringify({ name: 'Pad', bufferId: 'buf-ai', durationSeconds: 4 });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({ trackId: 't1', name: 'Pad', type: 'audio', audioBufferId: 'buf-ai' })
            );
        });
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    // #3759 round 7 — generated DDSP/Kokoro PCM exists only in this peer's
    // cache, so the AI-render drop must stage it and bind the hash before the
    // clip publishes; otherwise a receiving peer cannot request the bytes.
    it('stages the generated buffer of an AI-render drop and binds the staged hash', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 4 });
        mocks.stageClipAudioAsset.mockResolvedValue({ hash: 'ai-staged-hash', leaseId: 'ai-staged-lease' });

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-ai-render') {
                        return JSON.stringify({ name: 'Pad', bufferId: 'buf-ai', durationSeconds: 4 });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({
                    trackId: 't1',
                    name: 'Pad',
                    audioBufferId: 'buf-ai',
                    assetHash: 'ai-staged-hash',
                })
            );
        });
        expect(mocks.stageClipAudioAsset).toHaveBeenCalledWith(expect.objectContaining({ duration: 4 }), 'Pad');
        expect(mocks.getAssetTransfer().promoteStagedAsset).toHaveBeenCalledWith('ai-staged-lease');
    });

    it('refuses an AI-render drop whose staged registration fails instead of publishing an unhashed clip', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        mocks.getCachedAudioBuffer.mockReturnValue({ duration: 4 });
        mocks.stageClipAudioAsset.mockRejectedValue(new Error('stage failed'));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) => {
                    if (type === 'application/x-sourdaw-ai-render') {
                        return JSON.stringify({ name: 'Pad', bufferId: 'buf-ai', durationSeconds: 4 });
                    }
                    return '';
                },
                files: [],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }], selectedTrackId: 't1' };

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('registered for sharing'), 'error');
    });

    it('handles external file drop (Audio)', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockFile = new File([''], 'snare.wav', { type: 'audio/wav' });
        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: () => '',
                files: [mockFile],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }] };
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('buf2', 1));

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(batchPayload('addClip')).toEqual(
                expect.objectContaining({
                    trackId: 't1',
                    name: 'snare',
                    type: 'audio',
                    audioBufferId: 'buf2',
                })
            );
        });
        const transfer = mocks.getAssetTransfer.mock.results[0]?.value;
        expect(transfer.promoteStagedAsset).toHaveBeenCalledOnce();
        expect(transfer.releaseStagedAsset).not.toHaveBeenCalled();
    });

    it('retains the drop-time selected track while an ordinary audio file decodes', async () => {
        const file = new File(['audio'], 'held.wav', { type: 'audio/wav' });
        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = {
            tracks: [
                { id: 't1', kind: 'audio' },
                { id: 't2', kind: 'audio' },
            ],
            selectedTrackId: 't1',
        };
        mocks.decodeAudioFile.mockImplementationOnce(async () => {
            mocks.trackStoreValue.value = {
                tracks: [
                    { id: 't1', kind: 'audio' },
                    { id: 't2', kind: 'audio' },
                ],
                selectedTrackId: 't2',
            };
            return decodedAudio('held-buffer', 1);
        });
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: { getData: () => '', files: [file] },
            } as any);
        });

        expect(batchPayload('addClip')).toEqual(expect.objectContaining({ trackId: 't1' }));
        expect(batchActions().map((candidate) => candidate.payload)).not.toContainEqual(
            expect.objectContaining({ trackId: 't2' })
        );
    });

    it('cancels an ordinary audio import when its captured target disappears', async () => {
        const file = new File(['audio'], 'gone.wav', { type: 'audio/wav' });
        const transfer = {
            stageLocalAsset: vi.fn(async () => {
                mocks.trackStoreValue.value = {
                    tracks: [{ id: 'successor-track', kind: 'audio', clips: [{ id: 'successor-clip' }] }],
                    selectedTrackId: 'successor-track',
                };
                return { hash: 'gone-hash', leaseId: 'gone-lease' };
            }),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn(),
        };
        mocks.getAssetTransfer.mockReturnValue(transfer);
        mocks.hitTestTrack.mockReturnValue('captured-track');
        mocks.trackStoreValue.value = {
            tracks: [{ id: 'captured-track', kind: 'audio', clips: [] }],
            selectedTrackId: 'captured-track',
        };
        mocks.decodeAudioFile.mockResolvedValueOnce(decodedAudio('gone-buffer', 1));
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: { getData: () => '', files: [file] },
            } as any);
        });

        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(transfer.releaseStagedAsset).toHaveBeenCalledWith('gone-lease');
        expect(mocks.discardDecodedAudioFileIfCurrent).toHaveBeenCalledWith(
            'gone-buffer',
            expect.objectContaining({ duration: 1 })
        );
        expect(mocks.trackStoreValue.value.tracks[0]?.clips).toEqual([{ id: 'successor-clip' }]);
    });

    it('aborts an AI-render drop onto a non-audio track when the batch refuses the new audio track', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: (type: string) =>
                    type === 'application/x-sourdaw-ai-render'
                        ? JSON.stringify({ name: 'Pad', bufferId: 'buf-ai', durationSeconds: 4 })
                        : '',
                files: [],
            },
        };

        // No track hit and no selected track: the drop compiles a batch with a
        // new audio track; a refusal from the batch (e.g. max track limit
        // reached) aborts the drop without promoting anything.
        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };
        mocks.executeAppActionBatch.mockResolvedValue({
            status: 'conflicted',
            reason: 'the track could not be created',
            actions: [],
        });

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        expect(batchActions().map((candidate) => candidate.type)).toContain('addTrack');
        expect(mocks.getAssetTransfer().promoteStagedAsset).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('recognizes an audio file by extension when the MIME type is empty', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        // A file whose type is '' (common for OS-level drops) but whose name
        // carries an audio extension must still be treated as audio.
        const mockFile = new File([''], 'loop.flac', { type: '' });
        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: () => '',
                files: [mockFile],
            },
        };

        mocks.hitTestTrack.mockReturnValue('t1');
        mocks.trackStoreValue.value = { tracks: [{ id: 't1', kind: 'audio' }] };
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('buf-flac', 1));

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        await waitFor(() => {
            expect(mocks.decodeAudioFile).toHaveBeenCalledWith(
                mockFile,
                expect.objectContaining({ retain: expect.any(Function), release: expect.any(Function) }),
                expect.objectContaining({ shouldContinue: expect.any(Function) })
            );
            expect(batchPayload('addClip')).toEqual(expect.objectContaining({ audioBufferId: 'buf-flac' }));
        });
    });

    it('aborts a raw audio file drop when no new audio track could be created', async () => {
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        const mockFile = new File([''], 'kick.wav', { type: 'audio/wav' });
        const mockEvent = {
            preventDefault: vi.fn(),
            dataTransfer: {
                getData: () => '',
                files: [mockFile],
            },
        };

        // No eligible track and a refusing batch -> abort, nothing retained.
        mocks.hitTestTrack.mockReturnValue(null);
        mocks.trackStoreValue.value = { tracks: [], selectedTrackId: null };
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('raw-buffer', 1));
        mocks.executeAppActionBatch.mockResolvedValue({
            status: 'conflicted',
            reason: 'the track could not be created',
            actions: [],
        });

        await act(async () => {
            await result.current.handleFileDrop(mockEvent as any);
        });

        expect(batchActions().map((candidate) => candidate.type)).toContain('addTrack');
        expect(mocks.getAssetTransfer().promoteStagedAsset).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('does not create a sample target track while file resolution belongs to a superseded project', async () => {
        let resolveSample!: (value: { status: 'resolved'; provider: 'browser'; file: File }) => void;
        mocks.resolveDroppedSampleFile.mockReturnValueOnce(
            new Promise((resolve) => {
                resolveSample = resolve;
            })
        );
        mocks.hitTestTrack.mockReturnValue(null);
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));
        let drop: Promise<void> = Promise.resolve();
        await act(async () => {
            drop = result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  name: 'Stale sample',
                                  id: 'sample-stale',
                                  path: 'stale.wav',
                                  libraryRootId: 'root',
                              })
                            : '',
                    files: [],
                },
            } as any);
        });
        await waitFor(() => {
            expect(mocks.resolveDroppedSampleFile).toHaveBeenCalledExactlyOnceWith({
                libraryRootId: 'root',
                relativePath: 'stale.wav',
                fallbackName: 'Stale sample',
            });
        });

        projectEpoch.advance();
        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(projectEpoch.currentAuthority().isCurrent()).toBe(true);
        await act(async () => {
            resolveSample({
                status: 'resolved',
                provider: 'browser',
                file: new File(['audio'], 'stale.wav', { type: 'audio/wav' }),
            });
            await drop;
        });

        expect(mocks.decodeAudioFile).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('releases the captured staged lease and decoded buffer when an audio drop is superseded during hashing', async () => {
        const transfer = {
            stageLocalAsset: vi.fn(async () => {
                projectEpoch.advance();
                return { hash: 'hash-stale', leaseId: 'lease-stale' };
            }),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn(),
        };
        mocks.getAssetTransfer.mockReturnValue(transfer);
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('audio-stale', 1));
        const file = new File(['audio'], 'stale.wav', { type: 'audio/wav' });
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: { getData: () => '', files: [file] },
            } as any);
        });

        expect(mocks.getAssetTransfer).toHaveBeenCalledTimes(1);
        expect(transfer.releaseStagedAsset).toHaveBeenCalledWith('lease-stale');
        expect(transfer.promoteStagedAsset).not.toHaveBeenCalled();
        expect(mocks.discardDecodedAudioFileIfCurrent).toHaveBeenCalledWith(
            'audio-stale',
            expect.objectContaining({ duration: 1 })
        );
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
        expect(projectEpoch.currentAuthority().isCurrent()).toBe(true);
    });

    it('cancels an ordinary audio import when the project changes while decoding', async () => {
        const file = new File(['audio'], 'superseded.wav', { type: 'audio/wav' });
        const transfer = {
            stageLocalAsset: vi.fn(),
            releaseStagedAsset: vi.fn(),
            promoteStagedAsset: vi.fn(),
        };
        mocks.getAssetTransfer.mockReturnValue(transfer);
        mocks.decodeAudioFile.mockImplementationOnce(async () => {
            projectEpoch.advance();
            return decodedAudio('audio-superseded-during-decode', 1);
        });
        const { result } = renderHook(() => useTimelineFileDrop({ getCanvasCoords, getBeatFromX }));

        await act(async () => {
            await result.current.handleFileDrop({
                preventDefault: vi.fn(),
                dataTransfer: { getData: () => '', files: [file] },
            } as any);
        });

        expect(mocks.discardDecodedAudioFileIfCurrent).toHaveBeenCalledWith(
            'audio-superseded-during-decode',
            expect.objectContaining({ duration: 1 })
        );
        expect(transfer.stageLocalAsset).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    function prepareRawLibraryDrop() {
        const file = new File(['original raw library bytes'], 'kick.wav', { type: 'audio/wav' });
        mocks.hitTestTrack.mockReturnValue('raw-track');
        mocks.trackStoreValue.value = { tracks: [{ id: 'raw-track', kind: 'audio' }], selectedTrackId: 'raw-track' };
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'desktop', file });
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('raw-buffer', 1));
        return file;
    }

    async function dispatchLibraryDrop(extraMetadata: Record<string, unknown> = {}) {
        const finished = Promise.withResolvers<void>();
        function DropTarget() {
            const drop = useTimelineFileDrop({ getCanvasCoords, getBeatFromX });
            return (
                <div
                    data-testid="library-drop"
                    onDrop={(event) => {
                        void drop.handleFileDrop(event).then(finished.resolve, finished.reject);
                    }}
                />
            );
        }
        const view = render(<DropTarget />);
        await act(async () => {
            fireEvent.drop(view.getByTestId('library-drop'), {
                dataTransfer: {
                    getData: (type: string) =>
                        type === 'application/x-sourdaw-sample'
                            ? JSON.stringify({
                                  id: 'sample-one',
                                  name: 'Kick',
                                  libraryRootId: 'root-one',
                                  path: 'Drums/kick.wav',
                                  ...extraMetadata,
                              })
                            : '',
                    files: [],
                },
            });
            await finished.promise;
        });
    }

    it('places explicit Sync intent with the decoded source beat span and original asset', async () => {
        const file = prepareRawLibraryDrop();
        mocks.resolveDroppedSampleFile.mockResolvedValue({ status: 'resolved', provider: 'browser', file });
        mocks.decodeAudioFile.mockResolvedValue(decodedAudio('loop-buffer', 1.25));

        await dispatchLibraryDrop({ timing: { mode: 'sync', sourceBpm: 80 }, durationSeconds: 10 });

        expect(batchPayload('addClip')).toMatchObject({
            startBeat: 10,
            endBeat: 10 + (1.25 * 80) / 60,
            audioBufferId: 'loop-buffer',
            assetHash: 'hash',
            stretchMode: 'repitch',
            stretchRatio: 120 / 80,
            audioOffsetSeconds: 0,
        });
        expect(mocks.getAssetTransfer().stageLocalAsset).toHaveBeenCalledExactlyOnceWith(file, 'kick.wav');
    });

    it.each([
        { mode: 'sync' },
        { mode: 'sync', sourceBpm: '120' },
        { mode: 'sync', sourceBpm: 401 },
        { mode: 'warp', sourceBpm: 120 },
    ])('rejects invalid timing %j before acquiring the source', async (timing) => {
        await dispatchLibraryDrop({ timing });

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Could not place the dropped sample — its metadata was malformed.',
            'error'
        );
        expect(mocks.resolveDroppedSampleFile).not.toHaveBeenCalled();
        expect(mocks.executeAppActionBatch).not.toHaveBeenCalled();
    });

    it.each([{ bpm: 80 }, { bpm: 80, timing: { mode: 'raw' } }])(
        'keeps the original timing for metadata %j',
        async (metadata) => {
            prepareRawLibraryDrop();
            mocks.decodeAudioFile.mockResolvedValue(decodedAudio('raw-buffer', 1.25));

            await dispatchLibraryDrop(metadata);

            const clip = batchPayload('addClip');
            expect(clip).toMatchObject({ startBeat: 10, endBeat: 13, audioBufferId: 'raw-buffer' });
            expect(clip).not.toHaveProperty('stretchRatio');
        }
    );

    it.each(['committed', 'committed-with-warning'])(
        'remembers raw provenance only after a definite %s and true promotion',
        async (status) => {
            const file = prepareRawLibraryDrop();
            mocks.executeAppActionBatch.mockResolvedValue({ status, actions: [] });
            await dispatchLibraryDrop();
            const transfer = mocks.getAssetTransfer();
            const stagedFile = transfer.stageLocalAsset.mock.calls[0]?.[0];
            if (!(stagedFile instanceof File)) {
                throw new TypeError('Expected the staged original raw library File');
            }
            expect(new TextDecoder().decode(await stagedFile.arrayBuffer())).toBe('original raw library bytes');
            expect(transfer.stageLocalAsset).toHaveBeenCalledExactlyOnceWith(file, 'kick.wav');
            expect(transfer.promoteStagedAsset).toHaveBeenCalledExactlyOnceWith('lease');
            expect(mocks.rememberLibraryAssetMapping).toHaveBeenCalledExactlyOnceWith({
                hash: 'hash',
                sampleId: 'sample-one',
                libraryRootId: 'root-one',
                relativePath: 'Drums/kick.wav',
                isCurrent: expect.any(Function),
            });
            expect(mocks.rememberLibraryAssetMapping.mock.calls[0]![0].isCurrent()).toBe(true);
        }
    );

    it.each([false, undefined, 1])(
        'does not mistake promotion result %s for an actual live lease promotion',
        async (promotion) => {
            prepareRawLibraryDrop();
            mocks.getAssetTransfer().promoteStagedAsset.mockReturnValue(promotion);
            await dispatchLibraryDrop();
            expect(mocks.rememberLibraryAssetMapping).not.toHaveBeenCalled();
            expect(mocks.getAssetTransfer().releaseStagedAsset).not.toHaveBeenCalled();
            expect(mocks.discardDecodedAudioFileIfCurrent).not.toHaveBeenCalled();
        }
    );

    it('retains ambiguous committed media without claiming a successful raw binding', async () => {
        prepareRawLibraryDrop();
        mocks.executeAppActionBatch.mockResolvedValue({ status: 'ambiguous', reason: 'commit uncertain', actions: [] });
        await dispatchLibraryDrop();
        expect(mocks.getAssetTransfer().promoteStagedAsset).toHaveBeenCalledWith('lease');
        expect(mocks.rememberLibraryAssetMapping).not.toHaveBeenCalled();
        expect(mocks.getAssetTransfer().releaseStagedAsset).not.toHaveBeenCalled();
    });

    it('does not register after an invariant promotion error or stale post-commit authority', async () => {
        prepareRawLibraryDrop();
        mocks.getAssetTransfer().promoteStagedAsset.mockImplementation(() => {
            throw new Error('missing staged lease');
        });
        await dispatchLibraryDrop();
        expect(mocks.rememberLibraryAssetMapping).not.toHaveBeenCalled();
    });

    it('checks the original authority after a definite batch rather than recapturing the successor', async () => {
        prepareRawLibraryDrop();
        mocks.executeAppActionBatch.mockImplementation(async () => {
            projectEpoch.advance();
            return { status: 'committed', actions: [] };
        });
        await dispatchLibraryDrop();
        expect(mocks.rememberLibraryAssetMapping).not.toHaveBeenCalled();
        expect(mocks.getAssetTransfer().releaseStagedAsset).not.toHaveBeenCalled();
        expect(projectEpoch.latest()?.isCurrent()).toBe(false);
    });

    it('does not roll back a committed drop when optional mapping persistence refuses', async () => {
        prepareRawLibraryDrop();
        mocks.rememberLibraryAssetMapping.mockRejectedValue(new Error('controlled settings quota'));
        await dispatchLibraryDrop();
        expect(mocks.getAssetTransfer().releaseStagedAsset).not.toHaveBeenCalled();
        expect(mocks.discardDecodedAudioFileIfCurrent).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(batchPayload('addClip').assetHash).toBe('hash');
    });

    it('persists the real no-session manager raw SHA from the actual drop into reopened local IDB', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        const nativeClone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
            const cloned: unknown = nativeClone(value);
            if (
                typeof value === 'object' &&
                value !== null &&
                'blob' in value &&
                value.blob instanceof Blob &&
                typeof cloned === 'object' &&
                cloned !== null
            ) {
                Reflect.set(cloned, 'blob', value.blob.slice(0, value.blob.size, value.blob.type));
            }
            return cloned;
        });
        const library = await vi.importActual<typeof import('#/modules/SampleLibrary/useCases')>(
            '#/modules/SampleLibrary/useCases'
        );
        const collaboration = await vi.importActual<typeof import('#/modules/Collaboration/useCases')>(
            '#/modules/Collaboration/useCases'
        );
        const collaborationPorts = await vi.importActual<typeof import('#/modules/Collaboration/ports')>(
            '#/modules/Collaboration/ports'
        );
        collaborationPorts.configureCollaborationAssetOwner({
            captureOwnerId: () => 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        });
        const transfer = collaboration.getAssetTransfer();
        if (!transfer) {
            throw new TypeError('Expected the real no-session project manager');
        }
        try {
            const file = prepareRawLibraryDrop();
            mocks.getAssetTransfer.mockReturnValue(transfer);
            injectDependencies(library.rememberLibraryAssetMapping, {
                mappings: library.rememberLibraryAssetMapping._deps.mappings,
                libraryStore: {
                    value: {
                        roots: [{ id: 'root-one', status: 'ready' }],
                        samples: [
                            {
                                id: 'sample-one',
                                libraryRootId: 'root-one',
                                relativePath: 'Drums/kick.wav',
                                sync: { exists: true },
                            },
                        ],
                    },
                },
            });
            mocks.rememberLibraryAssetMapping.mockImplementation(library.rememberLibraryAssetMapping);
            const promotion = vi.spyOn(transfer, 'promoteStagedAsset');
            await dispatchLibraryDrop();
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
            const hash = `sha256:${Array.from(digest, (value) => value.toString(16).padStart(2, '0')).join('')}`;
            expect(batchPayload('addClip').assetHash).toBe(hash);
            expect(promotion.mock.results[0]?.value).toBe(true);
            const rows = await new Promise<unknown[]>((resolve, reject) => {
                const open = indexedDB.open('sourdaw-library-asset-mappings', 1);
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const db = open.result;
                    const transaction = db.transaction('mappings', 'readonly');
                    const request = transaction.objectStore('mappings').getAll();
                    transaction.oncomplete = () => {
                        db.close();
                        resolve(request.result);
                    };
                    transaction.onabort = () => {
                        db.close();
                        reject(transaction.error);
                    };
                };
            });
            expect(rows).toEqual([
                {
                    schemaVersion: 1,
                    localPeerSettingsId: expect.stringMatching(/^[a-f0-9-]{36}$/),
                    hash,
                    sampleId: 'sample-one',
                    libraryRootId: 'root-one',
                    relativePath: 'Drums/kick.wav',
                },
            ]);
        } finally {
            transfer.dispose();
            vi.unstubAllGlobals();
        }
    });
});
