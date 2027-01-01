import { expect } from './e2eTest';

import type { AuditionReference, SourceStart } from './agentMixingAuditionProbeContract';

export function expectBoundaryFit(reference: AuditionReference | undefined, origin: number) {
    if (reference?.status !== 'dated') {
        throw new Error(`Boundary PCM date refused: ${JSON.stringify(reference)}`);
    }
    const { result, evidence } = reference;
    expect(result.audioFrame).toBe(origin);
    expect(result.bestShift).toBe(0);
    expect(result.residual).toBeLessThan(0.00001);
    expect(result.count).toBe(1024);
    expect(evidence.fitted).toHaveLength(8);
    const fit = evidence.fitted?.[0];
    const searchEnd = evidence.search?.[1];
    if (fit === undefined || searchEnd === undefined) {
        throw new Error(`Boundary fit dates unavailable: ${JSON.stringify(evidence)}`);
    }
    expect(fit).toBeGreaterThanOrEqual(searchEnd);
    return evidence;
}

/** What the product asked of its source start call. */
export function expectProductStart(start: SourceStart | undefined, side: 'baseline' | 'preview') {
    expect(start, 'the product never started a source').toBeDefined();
    if (start === undefined) {
        return;
    }
    expect(
        start.requestedWhen === null || start.requestedWhen <= start.callTime,
        'the product asked for a delayed start'
    ).toBe(true);
    expect(start.side).toBe(side);
    expect(start.gain).toBe(Math.fround(start.expectedGain));
    expect(start.offset).toBe(0);
    expect(start.duration).toBeNull();
    expect(start.frames).toBe(start.expectedFrames);
    expect(start.frames).toBeGreaterThan(0);
    expect(start.gain).toBeGreaterThan(0);
    expect(start.gain).toBeLessThanOrEqual(1);
}
