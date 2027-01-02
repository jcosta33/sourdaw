import { describe, expect, it, vi } from 'vitest';
import { setClipAudioAssetStager } from '#/modules/Arrangement/useCases';
import { audioBufferCache } from '#/modules/AudioEngine/stores';
import {
    cacheAudioBuffer,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { stageAudioBufferAsset } from '#/modules/AudioRendering/useCases';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { undo } from '#/modules/Command/useCases';
import { libraryStore } from '#/modules/SampleLibrary/stores';
import { type NotifyPayload } from '#/utils/Notification/notificationEventBus';
import { placeLibrarySample } from '../placeLibrarySample';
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

const factoryRender = vi.hoisted(() => vi.fn());
vi.mock('#/modules/FactorySynthesis/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/FactorySynthesis/useCases')>()),
    renderFactorySamples: factoryRender,
}));

function seedFactorySample(factoryId: string, rendered: AudioBuffer): () => void {
    const previousLibrary = libraryStore.value;
    if (!previousLibrary) {
        throw new Error('Expected sample library state');
    }
    libraryStore.set({
        ...previousLibrary,
        roots: [
            {
                id: 'factory',
                name: 'Factory',
                provider: 'browser',
                rootRef: '',
                connectedAt: 0,
                status: 'ready',
                fileCount: 1,
                settings: { recursive: true },
            },
        ],
        samples: [
            {
                id: factoryId,
                libraryRootId: 'factory',
                relativePath: `${NAME}.factory`,
                displayName: NAME,
                ext: 'factory',
                folder: '',
                sync: { exists: true, status: 'analyzed' },
                format: {
                    durationSec: rendered.duration,
                    sampleRate: rendered.sampleRate,
                    channels: rendered.numberOfChannels,
                    bitDepth: 32,
                },
                tags: ['factory'],
                favorite: false,
            },
        ],
    });
    return () => {
        libraryStore.set(previousLibrary);
    };
}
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

describe('factory sample placement residency', () => {
    const fixture = registerSamplePlacementResidencyFixture('factory', () => {
        factoryRender.mockReset();
        batchAdmission.pressure = undefined;
        batchAdmission.actions = [];
    });

    it('refuses a concurrent same-ID cache fill while cold factory rendering is pending', async () => {
        const factoryId = 'factory-cold-race';
        const rendered = originalPcm();
        const replacement = originalPcm();
        replacement.copyToChannel(new Float32Array([0.75, -0.25, 0.875, 0.5, -0.5, 0.125, -0.9375]), 0);
        replacement.copyToChannel(new Float32Array([-0.125, 0.625, -0.75, 0.25, 0.5, -0.375, 0.8125]), 1);
        const renderStarted = deferred<void>();
        const continueRender = deferred<void>();
        factoryRender.mockImplementation(async () => {
            renderStarted.resolve();
            await continueRender.promise;
            return [{ id: factoryId, name: NAME, category: 'drums', tags: ['factory'], buffer: rendered }];
        });
        const restoreLibrary = seedFactorySample(factoryId, rendered);
        const beforeRaw = structuredClone(rootTracks());
        const beforeProjected = structuredClone(projectedTracks());
        const beforeHistory = history();
        let stageCalls = 0;
        const stagedBuffers: AudioBuffer[] = [];
        setClipAudioAssetStager(async (buffer, name) => {
            stageCalls += 1;
            stagedBuffers.push(buffer);
            return stageAudioBufferAsset(buffer, name);
        });
        const placement = placeLibrarySample({
            sample: { id: factoryId, name: NAME },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        try {
            await Promise.race([
                renderStarted.promise,
                placement.then(() => {
                    throw new Error('Placement ended before factory rendering');
                }),
            ]);
            cacheAudioBuffer({ bufferId: factoryId, buffer: replacement });
            expect(getCachedAudioBuffer({ bufferId: factoryId })).toBe(replacement);
        } finally {
            continueRender.resolve();
            await placement;
            restoreLibrary();
        }

        expect(batchAdmission.actions).toEqual([]);
        expect(stageCalls).toBe(0);
        expect(stagedBuffers).toEqual([]);
        expect(rootTracks()).toStrictEqual(beforeRaw);
        expect(projectedTracks()).toStrictEqual(beforeProjected);
        expect(history()).toStrictEqual(beforeHistory);
        expect(getCachedAudioBuffer({ bufferId: factoryId })).toBe(replacement);
        expect(fixture.notifications).toMatchObject([
            { message: `Could not place "${NAME}" — its audio changed before placement.`, level: 'error' },
        ]);
    });

    it('places freshly rendered PCM when cold factory resolution has no cache race', async () => {
        const factoryId = 'factory-cold-render';
        const rendered = originalPcm();
        factoryRender.mockResolvedValue([
            { id: factoryId, name: NAME, category: 'drums', tags: ['factory'], buffer: rendered },
        ]);
        const restoreLibrary = seedFactorySample(factoryId, rendered);
        const stagedBuffers: AudioBuffer[] = [];
        const entered = deferred<void>();
        const continueStaging = deferred<void>();
        let staged: Awaited<ReturnType<typeof stageAudioBufferAsset>> | undefined;
        let checkedCommitAdmission = false;
        setClipAudioAssetStager(async (buffer, name) => {
            stagedBuffers.push(buffer);
            entered.resolve();
            await continueStaging.promise;
            staged = await stageAudioBufferAsset(buffer, name);
            return staged;
        });
        batchAdmission.pressure = () => {
            if (checkedCommitAdmission) {
                return;
            }
            checkedCommitAdmission = true;
            expect(rootTracks()[0]!.clips).toEqual([]);
            fixture.evictUnprotected();
            expectOriginalPcm(rendered, factoryId);
        };
        const priorPast = [...history().past];
        const placement = placeLibrarySample({
            sample: { id: factoryId, name: NAME },
            placement: { trackId: 'target', startBeat: 8 },
            authority: { isCurrent: () => true },
            origin: 'timeline-drop',
            readTempo: () => 120,
        });
        try {
            await Promise.race([
                entered.promise,
                placement.then(() => {
                    throw new Error('Factory placement ended before staging');
                }),
            ]);
            expect(rootTracks()[0]!.clips).toEqual([]);
            fixture.evictUnprotected();
            expectOriginalPcm(rendered, factoryId);
        } finally {
            continueStaging.resolve();
            try {
                await placement;
            } finally {
                batchAdmission.pressure = undefined;
                restoreLibrary();
            }
        }

        expect(checkedCommitAdmission).toBe(true);
        expect(factoryRender).toHaveBeenCalledTimes(1);
        expect(batchAdmission.actions).toHaveLength(1);
        expect(stagedBuffers).toHaveLength(1);
        expect(stagedBuffers[0]).toBe(rendered);
        if (!staged) {
            throw new Error('Expected freshly rendered PCM to be staged');
        }
        const placed = projectedTracks()[0]!.clips;
        expect(placed).toHaveLength(1);
        expect(placed[0]).toMatchObject({
            trackId: 'target',
            type: 'audio',
            name: NAME,
            startBeat: 8,
            endBeat: 9,
            audioBufferId: factoryId,
            assetHash: staged.hash,
        });
        expect(rootTracks()).toEqual(projectedTracks());
        expect(history().past).toHaveLength(priorPast.length + 1);
        expect(history().past.slice(0, -1)).toStrictEqual(priorPast);
        expect(history().future).toEqual([]);
        expect(getCachedAudioBuffer({ bufferId: factoryId })).toBe(rendered);
        await undo({ stepOverConflicts: false });
        fixture.evictUnprotected();
        expect(audioBufferCache.has(factoryId)).toBe(false);
        expect(fixture.notifications).toEqual([]);
    });

    it.each(['staging-failure', 'stale-authority'] as const)(
        'releases cold factory residency hold and staged lease without project effects after %s',
        async (outcome) => {
            const factoryId = `factory-cold-${outcome}`;
            const rendered = originalPcm();
            factoryRender.mockResolvedValue([
                { id: factoryId, name: NAME, category: 'drums', tags: ['factory'], buffer: rendered },
            ]);
            const restoreLibrary = seedFactorySample(factoryId, rendered);
            const beforeRaw = structuredClone(rootTracks());
            const beforeProjected = structuredClone(projectedTracks());
            const beforeHistory = history();
            const entered = deferred<void>();
            const continueStaging = deferred<void>();
            let current = true;
            let staged: Awaited<ReturnType<typeof stageAudioBufferAsset>> | undefined;
            setClipAudioAssetStager(async (buffer, name) => {
                entered.resolve();
                await continueStaging.promise;
                if (outcome === 'staging-failure') {
                    throw new Error('External asset storage refused staging');
                }
                staged = await stageAudioBufferAsset(buffer, name);
                return staged;
            });
            const placement = placeLibrarySample({
                sample: { id: factoryId, name: NAME },
                placement: { trackId: 'target', startBeat: 8 },
                authority: { isCurrent: () => current },
                origin: 'timeline-drop',
                readTempo: () => 120,
            });
            try {
                await Promise.race([
                    entered.promise,
                    placement.then(() => {
                        throw new Error('Factory placement ended before staging');
                    }),
                ]);
                expect(rootTracks()[0]!.clips).toEqual([]);
                fixture.evictUnprotected();
                expectOriginalPcm(rendered, factoryId);
                if (outcome === 'stale-authority') {
                    current = false;
                }
            } finally {
                continueStaging.resolve();
                await placement;
                restoreLibrary();
            }

            expect(rootTracks()).toStrictEqual(beforeRaw);
            expect(projectedTracks()).toStrictEqual(beforeProjected);
            expect(history()).toStrictEqual(beforeHistory);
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
            fixture.evictUnprotected();
            expect(audioBufferCache.has(factoryId)).toBe(false);
        }
    );
});
