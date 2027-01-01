import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('../../repositories/sampleLoader/helpers', () => ({
    WEB_LOD: 0,
}));

vi.mock('../../repositories/sampleLoader/loadInstrumentFromManifest', () => ({
    loadInstrumentFromManifest: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../stores/levainStore', () => ({
    setSampleLoadProgress: vi.fn(),
    setSampleLoadError: vi.fn(),
    setOfflineLoadError: vi.fn(),
}));

vi.mock('../../repositories/sampleLoader/resolveSampleBasePath', () => ({
    resolveSampleBasePath: vi.fn((instrumentId: string) => Promise.resolve(`/samples/levain/${instrumentId}`)),
}));

import { logger } from '#/infra/logger/appLogger';

import { configureLevainZoneTableBuilder } from '../../ports/configureLevainZoneTableBuilder';
import { loadInstrumentFromManifest } from '../../repositories/sampleLoader/loadInstrumentFromManifest';
import { SharedBankOwnerEndedError } from '../../repositories/sampleLoader/sharedBankOwnerEnded';
import { setOfflineLoadError, setSampleLoadError, setSampleLoadProgress } from '../../stores/levainStore';
import { autoLoadLevainSamples } from '../autoLoadSamples';

import type { LevainBankSummary } from '../../models/LevainBankSummary';

describe('autoLoadLevainSamples', () => {
    beforeEach(() => {
        vi.mocked(loadInstrumentFromManifest).mockReset();
        vi.mocked(loadInstrumentFromManifest).mockResolvedValue(undefined);
        vi.mocked(setSampleLoadProgress).mockClear();
        vi.mocked(setSampleLoadError).mockClear();
        vi.mocked(setOfflineLoadError).mockClear();
        vi.mocked(logger.warn).mockClear();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('reports progress and calls the loader with the manifest URL', async () => {
        const port = {} as MessagePort;

        await autoLoadLevainSamples('d1', port, 'violin-1');

        expect(setSampleLoadProgress).toHaveBeenCalledWith('d1', 0.01);
        expect(loadInstrumentFromManifest).toHaveBeenCalledTimes(1);
        const loadCall = vi.mocked(loadInstrumentFromManifest).mock.calls[0];
        if (!loadCall) {
            throw new Error('Expected one Levain manifest load');
        }
        expect(loadCall[0]).toMatchObject({
            manifestUrl: '/samples/levain/violin-1/manifest.json',
            basePath: '/samples/levain/violin-1',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
            lod: 0,
            signal: undefined,
        });
        expect(loadCall[0].onProgress).toEqual(expect.any(Function));
        expect(setSampleLoadProgress).toHaveBeenCalledWith('d1', 1.0);
    });

    it('hands the recordings being loaded to the progress observer', async () => {
        const observed = vi.fn();
        const summary: LevainBankSummary = { instrumentId: 'violin-1', recordings: [], recordedSlurs: false };

        await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1', undefined, observed);
        vi.mocked(loadInstrumentFromManifest).mock.calls[0]![0].onBankSummary!(summary);

        expect(observed).toHaveBeenLastCalledWith({ type: 'bank', summary });
    });

    it('keeps an earlier offline failure when an offline load was aborted as it finished', async () => {
        const controller = new AbortController();
        vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => {
            controller.abort();
            return Promise.resolve(undefined);
        });

        await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1', controller.signal, undefined, 'none');

        expect(loadInstrumentFromManifest).toHaveBeenCalled();
        expect(setOfflineLoadError).not.toHaveBeenCalled();
    });

    it('forwards real queued activity without changing UI progress and ignores it after abort', async () => {
        const pending = Promise.withResolvers<undefined>();
        vi.mocked(loadInstrumentFromManifest).mockImplementation(() => pending.promise);
        const controller = new AbortController();
        const observed = vi.fn();
        const loading = autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1', controller.signal, observed);
        await vi.waitFor(() => expect(loadInstrumentFromManifest).toHaveBeenCalledTimes(1));
        const report = vi.mocked(loadInstrumentFromManifest).mock.calls[0]![0].onProgress!;
        report(0.25);
        const writes = vi.mocked(setSampleLoadProgress).mock.calls.length;
        report({ type: 'activity' });
        expect(observed).toHaveBeenLastCalledWith({ type: 'activity' });
        expect(setSampleLoadProgress).toHaveBeenCalledTimes(writes);
        controller.abort();
        report({ type: 'activity' });
        expect(observed).toHaveBeenCalledTimes(2);
        pending.resolve(undefined);
        await loading;
    });

    it('hands the loader the configured zone table builder, so no route builds tables on the render thread', async () => {
        const tables = { lut: new Uint32Array([0, 1]), arena: new Uint32Array([0]) };
        const builder = vi.fn(() => Promise.resolve(tables));
        const request = { zones: [], numArticulations: 1, numMics: 1 };
        configureLevainZoneTableBuilder(builder);

        await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');

        const loadCall = vi.mocked(loadInstrumentFromManifest).mock.calls[0];
        if (!loadCall) {
            throw new Error('Expected one Levain manifest load');
        }
        await expect(loadCall[0].buildZoneTables(request)).resolves.toBe(tables);
        expect(builder).toHaveBeenCalledExactlyOnceWith(request, undefined);
    });

    describe('the 300ms completion-clear and its abort guard', () => {
        it('clears the progress bar 300ms after a successful load completes', async () => {
            await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');

            expect(setSampleLoadProgress).toHaveBeenCalledWith('d1', 1.0);
            expect(setSampleLoadProgress).not.toHaveBeenCalledWith('d1', null);

            vi.advanceTimersByTime(300);

            expect(setSampleLoadProgress).toHaveBeenCalledWith('d1', null);
        });

        it('does not clear the bar when the load was superseded before the delay fires', async () => {
            const controller = new AbortController();

            await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1', controller.signal);

            // Completion ran (1.0 set) and scheduled the clear; a newer load now
            // supersedes this one before the 300ms timer fires.
            expect(setSampleLoadProgress).toHaveBeenCalledWith('d1', 1.0);
            controller.abort();

            vi.advanceTimersByTime(300);

            expect(setSampleLoadProgress).not.toHaveBeenCalledWith('d1', null);
        });

        it('does not clear the progress of a newer load that started before the delay fired', async () => {
            await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');
            const pending = Promise.withResolvers<undefined>();
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => pending.promise);
            const newer = autoLoadLevainSamples('d1', {} as MessagePort, 'cello');
            await vi.advanceTimersByTimeAsync(0);
            expect(loadInstrumentFromManifest).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(300);

            expect(setSampleLoadProgress).not.toHaveBeenCalledWith('d1', null);
            pending.resolve(undefined);
            await newer;
        });

        it('leaves a finished load its pending clear when a load without a load bar follows', async () => {
            await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');
            await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1', undefined, undefined, 'none');

            await vi.advanceTimersByTimeAsync(300);

            expect(setSampleLoadProgress).toHaveBeenLastCalledWith('d1', null);
        });

        it('still clears the bar of one device when a load starts for another', async () => {
            await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');
            const pending = Promise.withResolvers<undefined>();
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => pending.promise);
            const other = autoLoadLevainSamples('d2', {} as MessagePort, 'cello');

            await vi.advanceTimersByTimeAsync(300);

            expect(setSampleLoadProgress).toHaveBeenCalledWith('d1', null);
            pending.resolve(undefined);
            await other;
        });
    });

    describe('fix 3 — load failures surface an error instead of a synthetic 100%', () => {
        it('records an error and never claims completion when the loader rejects', async () => {
            vi.mocked(loadInstrumentFromManifest).mockRejectedValueOnce(new Error('boom'));

            await expect(autoLoadLevainSamples('d1', {} as MessagePort, 'cello')).rejects.toThrow('boom');

            expect(setSampleLoadError).toHaveBeenCalledWith('d1', 'boom');
            // The old code set progress to 1.0 in a finally even on error.
            expect(setSampleLoadProgress).not.toHaveBeenCalledWith('d1', 1.0);
        });
    });

    describe('a load orphaned by the device it shared a bank with', () => {
        // Devices of one instrument share a bank: one device uploads, the others
        // follow it. When the uploader's processor is disposed (a rollback, a
        // removed track) the worklet fails every follower with the uploader's
        // reason, though the follower itself was never disposed or aborted.
        const ownerEnded = (): Error =>
            new SharedBankOwnerEndedError('Levain sample-bank load failed: Levain processor was disposed');

        it('loads again instead of warning or failing, so the surviving device is not left without samples', async () => {
            vi.mocked(loadInstrumentFromManifest)
                .mockRejectedValueOnce(ownerEnded())
                .mockResolvedValueOnce({
                    micPositions: ['close'],
                } as unknown as Awaited<ReturnType<typeof loadInstrumentFromManifest>>);

            const result = await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');

            expect(result).toEqual(['close']);
            expect(loadInstrumentFromManifest).toHaveBeenCalledTimes(2);
            expect(logger.warn).not.toHaveBeenCalled();
            expect(setSampleLoadError).not.toHaveBeenCalled();
        });

        it('does not load again once its own load was aborted', async () => {
            const controller = new AbortController();
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => {
                controller.abort();
                return Promise.reject(ownerEnded());
            });

            const result = await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1', controller.signal);

            expect(result).toBeNull();
            expect(loadInstrumentFromManifest).toHaveBeenCalledTimes(1);
            expect(logger.warn).not.toHaveBeenCalled();
        });

        it('still warns and rejects when a load fails for a reason of its own', async () => {
            vi.mocked(loadInstrumentFromManifest).mockRejectedValueOnce(new Error('network down'));

            await expect(autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1')).rejects.toThrow('network down');

            expect(loadInstrumentFromManifest).toHaveBeenCalledTimes(1);
            expect(logger.warn).toHaveBeenCalledTimes(1);
            expect(setSampleLoadError).toHaveBeenCalledWith('d1', 'network down');
        });
    });

    describe('return value — the live route (loadSamplesForInstrument) owns loadedMicPositions, not this loader', () => {
        // The offline render route (prepareOfflineLevain) drives this same
        // function with the live device's id and an offline render node's
        // port; a store write here would let an export or freeze clear or
        // overwrite the live panel's rows. This function reports the outcome
        // only through its return value — the mocked store module above
        // exposes no `setLoadedMicPositions` at all, so any regression that
        // tried to call one would throw here rather than silently pass.
        it('returns the bank names on a successful load', async () => {
            vi.mocked(loadInstrumentFromManifest).mockResolvedValueOnce({
                micPositions: ['close', 'room'],
            } as unknown as Awaited<ReturnType<typeof loadInstrumentFromManifest>>);

            const result = await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');

            expect(result).toEqual(['close', 'room']);
        });

        it('returns null when the loader resolves no bank', async () => {
            const result = await autoLoadLevainSamples('d1', {} as MessagePort, 'violin-1');

            expect(result).toBeNull();
        });

        it('rejects instead of returning when the load fails', async () => {
            vi.mocked(loadInstrumentFromManifest).mockRejectedValueOnce(new Error('boom'));

            await expect(autoLoadLevainSamples('d1', {} as MessagePort, 'cello')).rejects.toThrow('boom');
        });
    });

    describe('fix 2 — a superseded (aborted) load bails without owning the UI', () => {
        it('does not start the loader when already aborted', async () => {
            const controller = new AbortController();
            controller.abort();

            await autoLoadLevainSamples('d1', {} as MessagePort, 'viola', controller.signal);

            expect(loadInstrumentFromManifest).not.toHaveBeenCalled();
            expect(setSampleLoadProgress).not.toHaveBeenCalled();
        });

        it('does not claim 100% when aborted after the loader resolves', async () => {
            const controller = new AbortController();
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => {
                controller.abort();
                return Promise.resolve(undefined);
            });

            await autoLoadLevainSamples('d1', {} as MessagePort, 'flute', controller.signal);

            expect(setSampleLoadProgress).not.toHaveBeenCalledWith('d1', 1.0);
        });

        it('returns the committed bank names when the signal aborts after the loader resolves a bank', async () => {
            // `loadInstrumentFromManifest` only resolves a bank once the
            // worklet's `sampleBankLoaded` handshake message settles — the
            // engine already committed it, so a later abort cannot un-commit
            // it. The caller (`loadSamplesForInstrument`) needs these names to
            // restore them if the load that superseded this one goes on to
            // fail.
            const controller = new AbortController();
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => {
                controller.abort();
                return Promise.resolve({
                    micPositions: ['close', 'room'],
                } as unknown as Awaited<ReturnType<typeof loadInstrumentFromManifest>>);
            });

            const result = await autoLoadLevainSamples('d1', {} as MessagePort, 'flute', controller.signal);

            expect(result).toEqual(['close', 'room']);
            expect(setSampleLoadProgress).not.toHaveBeenCalledWith('d1', 1.0);
        });

        it('stays silent (no error) when an aborted load rejects', async () => {
            const controller = new AbortController();
            vi.mocked(loadInstrumentFromManifest).mockImplementationOnce(() => {
                controller.abort();
                return Promise.reject(new Error('aborted decode'));
            });

            await autoLoadLevainSamples('d1', {} as MessagePort, 'oboe', controller.signal);

            expect(setSampleLoadError).not.toHaveBeenCalled();
        });
    });
});
