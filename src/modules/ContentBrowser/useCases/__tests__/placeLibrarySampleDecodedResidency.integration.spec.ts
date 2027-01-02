import { File as NodeFile } from 'node:buffer';
import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { setClipAudioAssetStager } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import { cacheAudioBuffer, getCachedAudioBuffer, getAudioContext } from '#/modules/AudioEngine/useCases';
import { audioBufferToWav, stageAudioBufferAsset } from '#/modules/AudioRendering/useCases';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { redo, undo } from '#/modules/Command/useCases';
import { importedSampleLibrary } from '#/modules/SampleLibrary/useCases';
import { type NotifyPayload } from '#/utils/Notification/notificationEventBus';

import {
    NAME,
    deferred,
    originalPcm,
    rootTracks,
    projectedTracks,
    history,
    expectOriginalPcm,
    registerSamplePlacementResidencyFixture,
} from '../../__tests__/samplePlacementResidencyFixture';
import { placeLibrarySample } from '../placeLibrarySample';

const filesystem = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('#/modules/SampleLibrary/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/SampleLibrary/useCases')>()),
    resolveDroppedSampleFile: filesystem.read,
}));

const batchAdmission = vi.hoisted(() => ({
    pressure: undefined as (() => void) | undefined,
    actions: [] as unknown[],
}));
vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    const executeBatch: typeof actual.executeAppActionBatch = (actions, options) => {
        batchAdmission.actions.push(actions);
        return actual.executeAppActionBatch(actions, {
            ...options,
            shouldExecute: () => {
                batchAdmission.pressure?.();
                return options?.shouldExecute?.() ?? true;
            },
        });
    };
    return { ...actual, executeAppActionBatch: executeBatch };
});

describe('decoded sample placement residency', () => {
    const fixture = registerSamplePlacementResidencyFixture('decoded', () => {
        filesystem.read.mockReset();
        batchAdmission.pressure = undefined;
        batchAdmission.actions = [];
    });

    it('keeps placed imported audio through library removal and Undo/Redo', async () => {
        const original = originalPcm();
        const bytes = await audioBufferToWav(original, 32);
        const library = importedSampleLibrary();
        const imported = await library.import(
            new File([bytes], 'Imported.wav', { type: 'audio/wav' }),
            original.duration
        );
        const context = getAudioContext();
        const previousDecode = context.decodeAudioData;
        context.decodeAudioData = vi.fn().mockResolvedValue(original);
        const cacheWrites = vi.spyOn(audioBufferCache, 'set');
        const entered = deferred<void>();
        const continueStaging = deferred<void>();
        setClipAudioAssetStager(async (buffer, name) => {
            entered.resolve();
            await continueStaging.promise;
            return stageAudioBufferAsset(buffer, name);
        });
        const placement = placeLibrarySample({
            sample: { id: imported.id, name: NAME },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'browser-add',
            readTempo: () => 120,
        });
        let decodedId: string | undefined;
        try {
            await Promise.race([
                entered.promise,
                placement.then(() => {
                    throw new Error('Imported placement ended before staging');
                }),
            ]);
            decodedId = cacheWrites.mock.calls.find((call) => call[1] === original)?.[0];
            if (!decodedId) {
                throw new Error('Expected decoded cache identity');
            }
            fixture.evictUnprotected();
            expectOriginalPcm(original, decodedId);
        } finally {
            continueStaging.resolve();
            await placement;
            context.decodeAudioData = previousDecode;
            cacheWrites.mockRestore();
            setClipAudioAssetStager(stageAudioBufferAsset);
        }
        if (!decodedId) {
            throw new Error('Expected decoded cache identity');
        }
        const placed = structuredClone(projectedTracks()[0]?.clips[0]);
        expect(placed?.audioBufferId).toBe(decodedId);
        await library.remove(imported.id);
        await expect(library.read(imported.id)).resolves.toBeNull();
        expectOriginalPcm(original, decodedId);
        await undo({ stepOverConflicts: false });
        expect(projectedTracks()[0]?.clips).toEqual([]);
        await redo({ stepOverConflicts: false });
        expect(projectedTracks()[0]?.clips[0]).toEqual(placed);
        expectOriginalPcm(original, decodedId);
    });

    it('protects a newly decoded library file before staging and releases its hold after Undo', async () => {
        const original = originalPcm();
        const bytes = await audioBufferToWav(original, 32);
        const file = new NodeFile([bytes], 'Library.wav', { type: 'audio/wav' });
        filesystem.read.mockResolvedValue({ status: 'resolved', file });
        const context = getAudioContext();
        const previousDecode = context.decodeAudioData;
        const decoder = vi.fn<(input: ArrayBuffer) => Promise<AudioBuffer>>().mockResolvedValue(original);
        context.decodeAudioData = decoder;
        const cacheWrites = vi.spyOn(audioBufferCache, 'set');
        const transfer = getAssetTransfer();
        if (!transfer) {
            throw new Error('Expected real asset transfer');
        }
        const realStage = transfer.stageLocalAsset.bind(transfer);
        const beforeRaw = structuredClone(rootTracks());
        const beforeProjected = structuredClone(projectedTracks());
        const priorPast = [...history().past];
        const entered = deferred<void>();
        const continueStaging = deferred<void>();
        let staged: Awaited<ReturnType<typeof realStage>> | undefined;
        let decodedId: string | undefined;
        let checkedCommitAdmission = false;
        const staging = vi.spyOn(transfer, 'stageLocalAsset').mockImplementation(async (blob, name) => {
            entered.resolve();
            await continueStaging.promise;
            staged = await realStage(blob, name);
            return staged;
        });
        batchAdmission.pressure = () => {
            if (checkedCommitAdmission) {
                return;
            }
            checkedCommitAdmission = true;
            if (!decodedId) {
                throw new Error('Expected decoded identity at commit admission');
            }
            expect(rootTracks()[0]!.clips).toEqual([]);
            fixture.evictUnprotected();
            expectOriginalPcm(original, decodedId);
        };
        const placement = placeLibrarySample({
            sample: { id: 'library-file-entry', name: NAME, path: 'Library.wav', libraryRootId: 'browser-folder' },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        try {
            await Promise.race([
                entered.promise,
                placement.then(() => {
                    throw new Error(
                        `Library file placement ended before staging: ${JSON.stringify(fixture.notifications)}`
                    );
                }),
            ]);
            decodedId = cacheWrites.mock.calls.find((call) => call[1] === original)?.[0];
            if (!decodedId) {
                throw new Error('Expected actual decoded cache identity');
            }
            expect(decodedId).toMatch(/^audio-/);
            expect(rootTracks()[0]!.clips).toEqual([]);
            expect(projectedTracks()[0]!.clips).toEqual([]);
            fixture.evictUnprotected();
            expectOriginalPcm(original, decodedId);
        } finally {
            continueStaging.resolve();
            try {
                await placement;
            } finally {
                batchAdmission.pressure = undefined;
                context.decodeAudioData = previousDecode;
                staging.mockRestore();
                cacheWrites.mockRestore();
            }
        }
        flushAutomergeStorageWrites();
        if (!decodedId) {
            throw new Error('Expected decoded identity after placement');
        }
        if (!staged) {
            throw new Error('Expected real staged asset from library file');
        }
        expect(checkedCommitAdmission).toBe(true);
        expect(decoder).toHaveBeenCalledTimes(1);
        expect(new Uint8Array(decoder.mock.calls[0]![0])).toStrictEqual(new Uint8Array(bytes));
        const expectedHash = `sha256:${createHash('sha256').update(new Uint8Array(bytes)).digest('hex')}`;
        expect(staged.hash).toBe(expectedHash);
        const placed = projectedTracks()[0]!.clips;
        expect(placed).toHaveLength(1);
        expect(placed[0]).toMatchObject({
            trackId: 'target',
            type: 'audio',
            name: NAME,
            startBeat: 8,
            endBeat: 9,
            audioBufferId: decodedId,
            assetHash: expectedHash,
        });
        expect(rootTracks()).toEqual(projectedTracks());
        expect(rootTracks()[1]).toStrictEqual(beforeRaw[1]);
        expect(history().past).toHaveLength(priorPast.length + 1);
        expect(history().past[0]).toStrictEqual(priorPast[0]);
        expect(history().past.at(-1)?.groupLabel).toBe(`Drop sample: ${NAME}`);
        expect(history().future).toEqual([]);
        expectOriginalPcm(original, decodedId);
        const forwardRaw = structuredClone(rootTracks());
        const forwardProjected = structuredClone(projectedTracks());
        const forwardHistoryIds = history().past.map((entry) => entry.id);

        expect(await undo({ stepOverConflicts: false })).toMatchObject({ headConsumed: true });
        flushAutomergeStorageWrites();
        expect(rootTracks()).toStrictEqual(beforeRaw);
        expect(projectedTracks()).toStrictEqual(beforeProjected);
        expect(history().past).toStrictEqual(priorPast);
        expect(history().future).toHaveLength(1);
        await redo({ stepOverConflicts: false });
        flushAutomergeStorageWrites();
        expect(rootTracks()).toStrictEqual(forwardRaw);
        expect(projectedTracks()).toStrictEqual(forwardProjected);
        expect(history().past.map((entry) => entry.id)).toStrictEqual(forwardHistoryIds);
        expect(history().past[0]).toStrictEqual(priorPast[0]);
        expect(history().future).toEqual([]);
        expectOriginalPcm(original, decodedId);

        await undo({ stepOverConflicts: false });
        fixture.evictUnprotected();
        expect(audioBufferCache.has(decodedId)).toBe(false);
        expect(fixture.notifications).toEqual([]);
    });

    it.each(['staging-failure', 'stale-authority'] as const)(
        'releases decoded library-file PCM, hold, and lease without project effects after %s',
        async (outcome) => {
            const original = originalPcm();
            const bytes = await audioBufferToWav(original, 32);
            const file = new NodeFile([bytes], 'Library.wav', { type: 'audio/wav' });
            filesystem.read.mockResolvedValue({ status: 'resolved', file });
            const context = getAudioContext();
            const previousDecode = context.decodeAudioData;
            context.decodeAudioData = vi.fn<(input: ArrayBuffer) => Promise<AudioBuffer>>().mockResolvedValue(original);
            const cacheWrites = vi.spyOn(audioBufferCache, 'set');
            const transfer = getAssetTransfer();
            if (!transfer) {
                throw new Error('Expected real asset transfer');
            }
            const realStage = transfer.stageLocalAsset.bind(transfer);
            const beforeRaw = structuredClone(rootTracks());
            const beforeProjected = structuredClone(projectedTracks());
            const beforeHistory = history();
            const entered = deferred<void>();
            const continueStaging = deferred<void>();
            let current = true;
            let staged: Awaited<ReturnType<typeof realStage>> | undefined;
            const staging = vi.spyOn(transfer, 'stageLocalAsset').mockImplementation(async (blob, name) => {
                entered.resolve();
                await continueStaging.promise;
                if (outcome === 'staging-failure') {
                    throw new Error('External asset storage refused staging');
                }
                staged = await realStage(blob, name);
                return staged;
            });
            const placement = placeLibrarySample({
                sample: { id: 'library-file-entry', name: NAME, path: 'Library.wav', libraryRootId: 'browser-folder' },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => current },
                origin: 'timeline-drop',
                readTempo: () => 120,
            });
            let decodedId: string | undefined;
            try {
                await Promise.race([
                    entered.promise,
                    placement.then(() => {
                        throw new Error('Library file placement ended before staging');
                    }),
                ]);
                decodedId = cacheWrites.mock.calls.find((call) => call[1] === original)?.[0];
                if (!decodedId) {
                    throw new Error('Expected actual decoded cache identity');
                }
                expect(rootTracks()[0]!.clips).toEqual([]);
                fixture.evictUnprotected();
                expectOriginalPcm(original, decodedId);
                if (outcome === 'stale-authority') {
                    current = false;
                }
            } finally {
                continueStaging.resolve();
                await placement;
                context.decodeAudioData = previousDecode;
                staging.mockRestore();
                cacheWrites.mockRestore();
            }
            if (!decodedId) {
                throw new Error('Expected decoded identity after placement');
            }
            expect(rootTracks()).toStrictEqual(beforeRaw);
            expect(projectedTracks()).toStrictEqual(beforeProjected);
            expect(history()).toStrictEqual(beforeHistory);
            expect(audioBufferCache.has(decodedId)).toBe(false);
            let promoteResult: boolean | undefined;
            let expectedPromoteResult: boolean | undefined;
            let expectedNotifications: Partial<NotifyPayload>[] = [];
            if (outcome === 'stale-authority') {
                if (!staged) {
                    throw new Error('Expected actual staged asset before authority became stale');
                }
                promoteResult = getAssetTransfer()?.promoteStagedAsset(staged.leaseId);
                expectedPromoteResult = false;
            } else {
                expectedNotifications = [
                    { message: `Failed to import "${NAME}" — asset registration failed`, level: 'error' },
                ];
            }
            expect(fixture.notifications).toHaveLength(expectedNotifications.length);
            expect(fixture.notifications).toMatchObject(expectedNotifications);
            expect(promoteResult).toBe(expectedPromoteResult);
            cacheAudioBuffer({ bufferId: decodedId, buffer: original });
            fixture.evictUnprotected();
            expect(audioBufferCache.has(decodedId)).toBe(false);
        }
    );

    it('preserves replacement decoded PCM when rejection cleans the prepared buffer', async () => {
        const original = originalPcm();
        const bytes = await audioBufferToWav(original, 32);
        const file = new NodeFile([bytes], 'Library.wav', { type: 'audio/wav' });
        filesystem.read.mockResolvedValue({ status: 'resolved', file });
        const context = getAudioContext();
        const previousDecode = context.decodeAudioData;
        context.decodeAudioData = vi.fn<(input: ArrayBuffer) => Promise<AudioBuffer>>().mockResolvedValue(original);
        const cacheWrites = vi.spyOn(audioBufferCache, 'set');
        const transfer = getAssetTransfer();
        if (!transfer) {
            throw new Error('Expected real asset transfer');
        }
        const realStage = transfer.stageLocalAsset.bind(transfer);
        const entered = deferred<void>();
        const continueStaging = deferred<void>();
        let staged: Awaited<ReturnType<typeof realStage>> | undefined;
        const staging = vi.spyOn(transfer, 'stageLocalAsset').mockImplementation(async (blob, name) => {
            entered.resolve();
            await continueStaging.promise;
            staged = await realStage(blob, name);
            return staged;
        });
        const beforeRaw = structuredClone(rootTracks());
        const beforeProjected = structuredClone(projectedTracks());
        const beforeHistory = history();
        const replacement = originalPcm();
        const placement = placeLibrarySample({
            sample: { id: 'library-file-entry', name: NAME, path: 'Library.wav', libraryRootId: 'browser-folder' },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        let decodedId: string | undefined;
        try {
            await Promise.race([
                entered.promise,
                placement.then(() => {
                    throw new Error(
                        `Placement ended before decoded PCM staging: ${JSON.stringify(fixture.notifications)}`
                    );
                }),
            ]);
            decodedId = cacheWrites.mock.calls.find((call) => call[1] === original)?.[0];
            if (!decodedId) {
                throw new Error('Expected actual decoded cache identity');
            }
            cacheAudioBuffer({ bufferId: decodedId, buffer: replacement });
            expect(getCachedAudioBuffer({ bufferId: decodedId })).toBe(replacement);
        } finally {
            continueStaging.resolve();
            await placement;
            context.decodeAudioData = previousDecode;
            staging.mockRestore();
            cacheWrites.mockRestore();
        }

        if (!decodedId) {
            throw new Error('Expected decoded identity after placement');
        }
        if (!staged) {
            throw new Error('Expected the original decoded PCM to finish staging');
        }
        expect(rootTracks()).toStrictEqual(beforeRaw);
        expect(projectedTracks()).toStrictEqual(beforeProjected);
        expect(history()).toStrictEqual(beforeHistory);
        expect(getCachedAudioBuffer({ bufferId: decodedId })).toBe(replacement);
        expect(getAssetTransfer()?.promoteStagedAsset(staged.leaseId)).toBe(false);
        expect(fixture.notifications).toMatchObject([{ level: 'error' }]);
        fixture.evictUnprotected();
        expect(audioBufferCache.has(decodedId)).toBe(false);
    });
});
