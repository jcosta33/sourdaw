import { beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreGrinderNeuralLibraryResult } from '../../repositories/neuralLibraryPersistence/restoreGrinderNeuralLibrary';
import { withGrinderNeuralLibraryWriteLock } from '../../services/withGrinderNeuralLibraryWriteLock';
import {
    DEFAULT_GRINDER_NEURAL_LIBRARY_STATE,
    grinderNeuralLibraryStore,
    setGrinderNeuralLibraryState,
} from '../../stores/grinderNeuralLibraryStore';
import { restoreGrinderNeuralLibrary } from '../restoreGrinderNeuralLibrary';

vi.mock('../../repositories/neuralLibraryPersistence/restoreGrinderNeuralLibrary', () => ({
    restoreGrinderNeuralLibraryResult: vi.fn(),
}));

const restoreMock = vi.mocked(restoreGrinderNeuralLibraryResult);

describe('restoreGrinderNeuralLibrary use case', () => {
    beforeEach(() => {
        grinderNeuralLibraryStore.set(DEFAULT_GRINDER_NEURAL_LIBRARY_STATE);
        restoreMock.mockReset();
    });

    it('should surface the differentiated persistence error to the store instead of an empty library', async () => {
        // Regression for Obs. 2: a quota / schema / permission failure used to be
        // collapsed to `[]`, making a blocked restore indistinguishable from an
        // empty library. The specific message must reach the store's error field.
        restoreMock.mockResolvedValue({
            ok: false,
            error: { code: 'permission_denied', message: 'Storage access was denied.' },
        });

        await restoreGrinderNeuralLibrary();

        const state = grinderNeuralLibraryStore.value;
        expect(state?.error).toBe('Storage access was denied.');
        expect(state?.restoreError).toBe('Storage access was denied.');
        expect(state?.entries).toEqual([]);
        expect(state?.loading).toBe(false);
        expect(state?.hydrated).toBe(true);
    });

    it('should populate entries and clear the error on a successful restore', async () => {
        restoreMock.mockResolvedValue({
            ok: true,
            entries: [
                {
                    id: 'imported-1',
                    source: 'imported',
                    name: 'Imported One',
                    family: 'NAM import',
                    placement: 'amp-capture',
                    description: 'Imported from one.nam',
                    importedAt: 1,
                    sourceFileName: 'one.nam',
                    sourceFileText: '{"name":"one"}',
                    profile: {
                        derivedFrom: 'nam',
                        sourceArchitecture: 'WaveNet',
                        sourceSampleRate: 48_000,
                        sourceWeightCount: 12,
                        preferredTier: 'standard',
                        inputDrive: 1.1,
                        asymmetry: 0.02,
                        outputTrim: 0.9,
                        contourMix: 0.2,
                        recurrentBias: 0.01,
                        convWeights: [[0.1, 0.7, 0.2]],
                        model: null,
                        modelDigest: null,
                    },
                },
            ],
        });

        await restoreGrinderNeuralLibrary();

        const state = grinderNeuralLibraryStore.value;
        expect(state?.error).toBeNull();
        expect(state?.restoreError).toBeNull();
        expect(state?.entries.map((entry) => entry.id)).toEqual(['imported-1']);
        expect(state?.hydrated).toBe(true);
    });

    it('serializes cold restore behind an in-flight neural library write lock', async () => {
        const events: string[] = [];
        const writeEntered = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const lockedWrite = withGrinderNeuralLibraryWriteLock(async () => {
            events.push('write-start');
            writeEntered.resolve();
            await gate.promise;
            events.push('write-end');
        });
        restoreMock.mockImplementation(async () => {
            events.push('restore-read');
            return { ok: true, entries: [] };
        });

        await writeEntered.promise;
        const restoring = restoreGrinderNeuralLibrary();
        expect(events).toEqual(['write-start']);

        gate.resolve();
        await Promise.all([lockedWrite, restoring]);

        expect(events).toEqual(['write-start', 'write-end', 'restore-read']);
    });

    it('preserves imported entries and quota error banners when a queued restore finds the store already hydrated', async () => {
        const gate = Promise.withResolvers<void>();
        const importedEntry = {
            id: 'imported-quota',
            source: 'imported' as const,
            name: 'Quota Amp',
            family: 'NAM import',
            placement: 'amp-capture' as const,
            description: 'Imported from quota.nam',
            importedAt: 2,
            sourceFileName: 'quota.nam',
            sourceFileText: '{"name":"quota"}',
            profile: {
                derivedFrom: 'nam' as const,
                sourceArchitecture: 'Linear',
                sourceSampleRate: 48_000,
                sourceWeightCount: 2,
                preferredTier: 'standard' as const,
                inputDrive: 1,
                asymmetry: 0,
                outputTrim: 1,
                contourMix: 0,
                recurrentBias: 0,
                convWeights: [[0.1, 0.2, 0.3]] as [number, number, number][],
                model: null,
                modelDigest: null,
            },
        };
        const lockedImport = withGrinderNeuralLibraryWriteLock(async () => {
            await gate.promise;
            setGrinderNeuralLibraryState({
                hydrated: true,
                loading: false,
                entries: [importedEntry],
                error: 'Storage is full — the imported neural models could not be saved.',
            });
        });

        const restoring = restoreGrinderNeuralLibrary();
        gate.resolve();
        await Promise.all([lockedImport, restoring]);

        expect(restoreMock).not.toHaveBeenCalled();
        expect(grinderNeuralLibraryStore.value?.entries).toEqual([importedEntry]);
        expect(grinderNeuralLibraryStore.value?.error).toBe(
            'Storage is full — the imported neural models could not be saved.'
        );
        expect(grinderNeuralLibraryStore.value?.loading).toBe(false);
    });

    it('clears loading, records error, and remains retryable when restoreGrinderNeuralLibraryResult throws', async () => {
        restoreMock.mockRejectedValueOnce(new Error('IndexedDB transaction aborted'));

        await expect(restoreGrinderNeuralLibrary()).rejects.toThrow('IndexedDB transaction aborted');

        expect(grinderNeuralLibraryStore.value?.loading).toBe(false);
        expect(grinderNeuralLibraryStore.value?.hydrated).toBe(false);
        expect(grinderNeuralLibraryStore.value?.error).toBe('IndexedDB transaction aborted');
        expect(grinderNeuralLibraryStore.value?.restoreError).toBe('IndexedDB transaction aborted');

        restoreMock.mockResolvedValueOnce({ ok: true, entries: [] });
        await restoreGrinderNeuralLibrary();

        expect(grinderNeuralLibraryStore.value?.hydrated).toBe(true);
        expect(grinderNeuralLibraryStore.value?.loading).toBe(false);
        expect(grinderNeuralLibraryStore.value?.error).toBeNull();
        expect(grinderNeuralLibraryStore.value?.restoreError).toBeNull();
    });

    it('deduplicates concurrent restore calls onto one shared promise even when IndexedDB rejects', async () => {
        const pendingRead = Promise.withResolvers<{ ok: true; entries: [] }>();
        restoreMock.mockReturnValueOnce(pendingRead.promise);

        const first = restoreGrinderNeuralLibrary();
        const second = restoreGrinderNeuralLibrary();

        expect(second).toBe(first);

        pendingRead.reject(new Error('IndexedDB locked'));
        await expect(first).rejects.toThrow('IndexedDB locked');
        await expect(second).rejects.toThrow('IndexedDB locked');
        expect(restoreMock).toHaveBeenCalledTimes(1);
        expect(grinderNeuralLibraryStore.value?.hydrated).toBe(false);
        expect(grinderNeuralLibraryStore.value?.loading).toBe(false);
    });
});
