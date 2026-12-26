/**
 * The throwaway engine a latency measurement builds is freed exactly once,
 * whether the measurement answers or a parameter write or the latency read
 * throws: the engine lives in wasm memory, which no garbage collector reclaims.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { measureLatentDeviceLatency } from '../measureLatentDeviceLatency';

const engines = vi.hoisted(() => {
    type Failure = 'none' | 'apply' | 'read';
    const state = { failure: 'none' as Failure, built: [] as FakeGrinder[], revisions: [] as string[] };

    class FakeGrinder {
        readonly sampleRate: number;
        frees = 0;
        writes: [string, number][] = [];

        constructor(sampleRate: number) {
            this.sampleRate = sampleRate;
            state.built.push(this);
        }

        set_param(name: string, value: number): void {
            if (state.failure === 'apply') {
                throw new Error('engine rejected the parameter');
            }
            this.writes.push([name, value]);
        }

        get_latency_samples(): number {
            if (state.failure === 'read') {
                throw new Error('engine could not report its latency');
            }
            return 26;
        }

        free(): void {
            this.frees += 1;
        }
    }

    class FakeBacteria extends FakeGrinder {
        constructor(sampleRate: number, corrected = false) {
            super(sampleRate);
            state.revisions.push(corrected ? 'corrected' : 'legacy');
        }
        static with_corrected_linear_crossover(sampleRate: number): FakeBacteria {
            return new FakeBacteria(sampleRate, true);
        }
    }
    return { state, FakeGrinder, FakeBacteria };
});

vi.mock('#/infra/audioWorklet/workletInitShared', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/audioWorklet/workletInitShared')>()),
    fetchCompiledWasmModule: () => Promise.resolve({}),
}));
vi.mock('../../../wasm/daw_dsp.js', () => ({
    initSync: () => undefined,
    GrinderInstance: engines.FakeGrinder,
    BacteriaInstance: engines.FakeBacteria,
}));

const LEAD_CHANNEL = [['channel', 2]] as const;

describe('measureLatentDeviceLatency', () => {
    beforeEach(() => {
        engines.state.failure = 'none';
        engines.state.built.length = 0;
        engines.state.revisions.length = 0;
    });

    it.each([2, 3, 2.00000001, undefined])(
        'selects the Bacteria latency probe from exact revision %s',
        async (revision) => {
            const parameters: Array<readonly [string, number]> = [['mix', 0.5]];
            if (revision !== undefined) {
                parameters.push(['linearCrossoverRevision', revision]);
            }
            await expect(measureLatentDeviceLatency('bacteria', parameters, 48000)).resolves.toBe(26);
            expect(engines.state.revisions).toEqual([revision === 2 ? 'corrected' : 'legacy']);
            expect(engines.state.built[0]?.writes).toEqual([['mix', 0.5]]);
            expect(engines.state.built[0]?.frees).toBe(1);
        }
    );

    it('answers the engine figure after the replayed parameters, and frees the engine once', async () => {
        await expect(measureLatentDeviceLatency('grinder', LEAD_CHANNEL, 44_100)).resolves.toBe(26);

        expect(engines.state.built.map(({ sampleRate, writes, frees }) => ({ sampleRate, writes, frees }))).toEqual([
            { sampleRate: 44_100, writes: [['channel', 2]], frees: 1 },
        ]);
    });

    it.each([
        { failure: 'apply', message: 'engine rejected the parameter' },
        { failure: 'read', message: 'engine could not report its latency' },
    ] as const)(
        'frees the engine once when the $failure throws, and passes the failure on',
        async ({ failure, message }) => {
            engines.state.failure = failure;

            await expect(measureLatentDeviceLatency('grinder', LEAD_CHANNEL, 44_100)).rejects.toThrow(message);

            expect(engines.state.built.map(({ frees }) => frees)).toEqual([1]);
        }
    );
});
