import { describe, expect, it } from 'vitest';

import {
    FIRST_REFLECTIONS_FULL_WIDTH,
    computeFirstReflectionsScene,
    type FirstReflectionsInput,
} from '../firstReflectionsGeometry';

const CATHEDRAL_INPUT: FirstReflectionsInput = {
    width: FIRST_REFLECTIONS_FULL_WIDTH,
    algorithm: 'plate',
    predelay: 40,
    size: 1,
    earlyLateBalance: 0.6,
    decay: 0.85,
    mix: 0.3,
    hasEarlyReflections: true,
    tailDecay1kHzSeconds: 7.7,
    isFrozen: false,
};

function parseTailY(tailTopPath: string): { startY: number; endY: number } {
    const match = /^M[0-9.-]+ ([0-9.-]+)L[0-9.-]+ ([0-9.-]+)$/u.exec(tailTopPath);
    if (!match) {
        throw new TypeError(`Unexpected tailTopPath: ${tailTopPath}`);
    }
    return {
        startY: Number(match[1]),
        endY: Number(match[2]),
    };
}

describe('computeFirstReflectionsScene', () => {
    it('places cathedral reflections, ticks, and dry label on a 200 ms axis', () => {
        const scene = computeFirstReflectionsScene(CATHEDRAL_INPUT);
        const xForMs = (ms: number): number => scene.left + ((scene.right - scene.left) * ms) / scene.maxMs;

        expect(scene.maxMs).toBe(200);
        expect(scene.ticks.map((tick) => tick.label)).toEqual(['0', '50', '100', '150', '200 ms']);
        expect(scene.reflections).toHaveLength(12);
        expect(scene.reflections[0]?.x).toBeCloseTo(xForMs(46), 6);
        expect(scene.reflections[11]?.x).toBeCloseTo(xForMs(112), 6);
        expect(scene.showDryLabel).toBe(true);
        expect(scene.ariaLabel).toBe('Dry sound, twelve reflections and the start of the tail, in time');
    });

    it('shifts reflections with predelay and size and rescales the axis up to seconds', () => {
        const longPredelay = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, predelay: 500, size: 1 });
        expect(longPredelay.maxMs).toBe(800);
        expect(longPredelay.ticks[4]?.label).toBe('800 ms');

        const small = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, predelay: 40, size: 0.75 });
        const larger = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, predelay: 40, size: 1 });
        expect(small.maxMs).toBe(200);
        expect(larger.maxMs).toBe(200);
        expect(larger.reflections[0]?.x ?? 0).toBeGreaterThan(small.reflections[0]?.x ?? 0);
        expect(larger.reflections[11]?.x ?? 0).toBeGreaterThan(small.reflections[11]?.x ?? 0);

        const reverse = computeFirstReflectionsScene({
            ...CATHEDRAL_INPUT,
            algorithm: 'reverse',
            size: 1,
            hasEarlyReflections: false,
        });
        expect(reverse.maxMs).toBe(4000);
        expect(reverse.ticks.map((tick) => tick.label)).toEqual(['0', '1', '2', '3', '4 s']);
    });

    it('lowers reflection height and raises tail height as earlyLateBalance increases', () => {
        const earlyHeavy = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, earlyLateBalance: 0.1 });
        const lateHeavy = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, earlyLateBalance: 0.9 });

        expect(lateHeavy.reflections[0]?.topY ?? 0).toBeGreaterThan(earlyHeavy.reflections[0]?.topY ?? 0);
        expect(parseTailY(lateHeavy.tailTopPath).startY).toBeLessThan(parseTailY(earlyHeavy.tailTopPath).startY);
    });

    it('emits no reflection stems and the tail-only aria label when early reflections are off', () => {
        const spring = computeFirstReflectionsScene({
            ...CATHEDRAL_INPUT,
            algorithm: 'spring',
            hasEarlyReflections: false,
        });
        const reverse = computeFirstReflectionsScene({
            ...CATHEDRAL_INPUT,
            algorithm: 'reverse',
            hasEarlyReflections: false,
        });

        expect(spring.reflections).toEqual([]);
        expect(spring.ariaLabel).toBe('Dry sound and the start of the tail, in time');
        expect(reverse.reflections).toEqual([]);
        expect(reverse.ariaLabel).toBe('Dry sound and the start of the tail, in time');
    });

    it('hides the Dry label when mix is full wet or when the first event is too close', () => {
        const fullWet = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, mix: 1 });
        expect(fullWet.dryTopY).toBe(fullWet.baselineY);
        expect(fullWet.showDryLabel).toBe(false);

        const cramped = computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, predelay: 0, size: 0 });
        expect(cramped.showDryLabel).toBe(false);
    });

    it('slopes the tail downward with finite 1 kHz decay, and holds flat when frozen or reverse', () => {
        const decaying = parseTailY(computeFirstReflectionsScene(CATHEDRAL_INPUT).tailTopPath);
        expect(decaying.endY).toBeGreaterThan(decaying.startY);

        const frozen = parseTailY(computeFirstReflectionsScene({ ...CATHEDRAL_INPUT, isFrozen: true }).tailTopPath);
        expect(frozen.endY).toBe(frozen.startY);

        const reverse = parseTailY(
            computeFirstReflectionsScene({
                ...CATHEDRAL_INPUT,
                algorithm: 'reverse',
                hasEarlyReflections: false,
            }).tailTopPath
        );
        expect(reverse.endY).toBe(reverse.startY);
    });
});
