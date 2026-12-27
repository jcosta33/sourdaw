import { describe, expect, it } from 'vitest';

import { startServer } from '../../crates/daw-dsp/benches/wasm/server.mjs';

import { repositoryRoot } from './helpers/quantumMeasurementFixtures.ts';

describe('quantum harness worklet module serving', () => {
    it('serves the Grand Boule consumer with a same-origin import of the shared frame clock', async () => {
        const server = await startServer(repositoryRoot);
        try {
            const worklet = await fetch(
                new URL('/src/modules/AudioEngine/worklets/grandBouleProcessor.ts', server.origin)
            );
            expect(worklet.status).toBe(200);
            const source = await worklet.text();
            const specifier = source.match(/\bfrom\s+(['"])([^'"]+\/workletFrameClock(?:\.ts)?)\1/)?.[2];
            if (specifier === undefined) {
                throw new Error('The served Grand Boule worklet did not import the frame clock');
            }
            expect(specifier).toBe('/src/infra/audioWorklet/workletFrameClock.ts');

            const clock = await fetch(new URL(specifier, worklet.url));
            expect(clock.status).toBe(200);
            expect(clock.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
            expect(clock.headers.get('cross-origin-opener-policy')).toBe('same-origin');
            expect(clock.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
            expect(clock.headers.get('cross-origin-resource-policy')).toBe('same-origin');
            const clockSource = await clock.text();
            expect(clockSource).toContain('export function createWorkletFrameClock(');
            expect(clockSource).toContain('export function advanceWorkletFrameClock(');
            expect(clockSource).not.toContain('export type WorkletFrameClock');
        } finally {
            await server.close();
        }
    });
});
