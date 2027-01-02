import { Blob as NodeBlob, File as NodeFile } from 'node:buffer';

import { toJS } from '@automerge/automerge';
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import { withProjectAudioStorageLock } from '#/infra/storage/withProjectAudioStorageLock';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { installTransactionalIndexedDb } from '#/infra/testing/installTransactionalIndexedDb';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setClipAudioAssetStager } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    cacheAudioBuffer,
    configureDurableAudioBufferOwnership,
    configureHistoryAudioBufferReferences,
    configureLiveAudioBufferReferences,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { stageAudioBufferAsset } from '#/modules/AudioRendering/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import {
    setNotificationEventBus,
    type NotifyPayload,
    type ConfirmPayload,
    type PromptPayload,
} from '#/utils/Notification/notificationEventBus';

// Web Audio is the external boundary; each declared frame has coherent PCM.
class PcmBuffer implements AudioBuffer {
    readonly duration: number;
    readonly length: number;
    readonly numberOfChannels: number;
    readonly sampleRate: number;
    private readonly channels: Float32Array<ArrayBuffer>[];

    constructor({ length, numberOfChannels = 1, sampleRate }: AudioBufferOptions) {
        this.length = length;
        this.numberOfChannels = numberOfChannels;
        this.sampleRate = sampleRate;
        this.duration = length / sampleRate;
        this.channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
    }

    getChannelData(channel: number): Float32Array<ArrayBuffer> {
        return this.channels[channel]!;
    }
    copyToChannel(source: Float32Array<ArrayBuffer>, channel: number, offset = 0): void {
        this.channels[channel]!.set(source, offset);
    }
    copyFromChannel(destination: Float32Array<ArrayBuffer>, channel: number, offset = 0): void {
        destination.set(this.channels[channel]!.subarray(offset, offset + destination.length));
    }
}

type Root = { tracks: { tracks: Track[] } };
type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };
export const BUFFER_ID = 'audio-imported-stereo-original';
export const NAME = 'Imported stereo original';
const CAPACITY = 64;

export function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((_resolve) => {
        resolve = _resolve;
    });
    return { promise, resolve };
}

export function originalPcm(): AudioBuffer {
    const buffer = new PcmBuffer({ length: 7, numberOfChannels: 2, sampleRate: 48_000 });
    buffer.copyToChannel(new Float32Array([0.125, -0.75, 0.5, 0, 0.9375, -0.03125, 0.25]), 0);
    buffer.copyToChannel(new Float32Array([-0.5, 0.25, 0.0625, -0.875, 0.375, 0.75, -0.125]), 1);
    return buffer;
}

export function rootTracks(): Track[] {
    const root = getCrdtDoc<Root>('root');
    if (!root) {
        throw new Error('Expected project authority');
    }
    return toJS(root).tracks.tracks;
}

export function projectedTracks(): Track[] {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected track projection');
    }
    return state.tracks;
}

export function history() {
    const state = undoHistoryStore.value;
    if (!state) {
        throw new Error('Expected actual Command history');
    }
    return state;
}

export function expectOriginalPcm(original: AudioBuffer, bufferId = BUFFER_ID): void {
    const actual = getCachedAudioBuffer({ bufferId });
    if (!actual) {
        throw new Error('Original imported PCM is unavailable');
    }
    expect(actual.length).toBe(7);
    expect(actual.sampleRate).toBe(48_000);
    expect(actual.numberOfChannels).toBe(2);
    for (let channel = 0; channel < 2; channel += 1) {
        expect(actual.getChannelData(channel)).toStrictEqual(original.getChannelData(channel));
    }
}

export function registerSamplePlacementResidencyFixture(suite: string, resetMocks: () => void) {
    const bus = createEventBus<NotificationEvents>();
    let storage: ReturnType<typeof installTransactionalIndexedDb>;
    let notifications: NotifyPayload[];
    let unsubscribe: () => void;
    let owner = 0;
    let burst = 0;

    function evictUnprotected(): void {
        burst += 1;
        for (let index = 0; index < CAPACITY; index += 1) {
            cacheAudioBuffer({
                bufferId: `unrelated-${burst}-${index}`,
                buffer: new PcmBuffer({ length: 1, sampleRate: 48_000 }),
            });
        }
    }

    const fixture = {
        get notifications() {
            return notifications;
        },
        evictUnprotected,
        releaseWrites: undefined as (() => Promise<void>) | undefined,
        advanceOwner: () => {
            owner += 1;
        },
    };

    beforeAll(() => {
        vi.stubGlobal('AudioBuffer', PcmBuffer);
        vi.stubGlobal('Blob', NodeBlob);
        vi.stubGlobal('File', NodeFile);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        storage = installTransactionalIndexedDb();
        unsubscribe = bus.on('ui.notify', (event) => {
            notifications.push(event);
        });
        setNotificationEventBus(bus);
    });

    beforeEach(async () => {
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        resetMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('library sample residency');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        clearActionHistory();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        const target = createTrack({ id: 'target', name: 'Target', kind: 'audio', withoutDefaultDevice: true });
        const keeper = createTrack({ id: 'keeper', name: 'Keeper', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ tracks: [target, { ...keeper, pan: -0.375 }], selectedTrackId: 'target', ghostClips: [] });
        flushAutomergeStorageWrites();
        await executeAppAction({
            type: 'renameTrack',
            payload: { trackId: 'keeper', name: 'Keeper edited', expectedName: 'Keeper' },
        });
        owner += 1;
        configureCollaborationAssetOwner({ captureOwnerId: () => `library-residency-${suite}-${owner}` });
        setClipAudioAssetStager(stageAudioBufferAsset);
        configureDurableAudioBufferOwnership(() => Promise.resolve([]));
        configureHistoryAudioBufferReferences(() => []);
        configureLiveAudioBufferReferences(() =>
            projectedTracks().flatMap((track) =>
                track.clips.flatMap((clip) => (clip.audioBufferId ? [clip.audioBufferId] : []))
            )
        );
        notifications = [];
    });

    afterEach(async () => {
        await fixture.releaseWrites?.();
        fixture.releaseWrites = undefined;
        getAssetTransfer()?.dispose();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        audioBufferCache.clear();
        await withProjectAudioStorageLock(async () => undefined);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        unsubscribe();
        await storage.dispose();
        vi.unstubAllGlobals();
    });
    return fixture;
}
