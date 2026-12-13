import { describe, expect, it } from 'vitest';

import { getToasterEngineId, TOASTER_ENGINE_MAP } from '../toasterEngineMap';

import type { DrumEngineType } from '../../models/ToasterKit';

describe('TOASTER_ENGINE_MAP', () => {
    it('maps every DrumEngineType to a Rust engine index', () => {
        // The map must be exhaustive: every variant of DrumEngineType is a key.
        const allEngines = Object.keys(TOASTER_ENGINE_MAP) as DrumEngineType[];
        expect(allEngines.length).toBeGreaterThanOrEqual(25);

        // The default map includes generic and circuit IDs. Named modal IDs are separate.
        for (const engine of allEngines) {
            const index = TOASTER_ENGINE_MAP[engine];
            expect(index).toBeGreaterThanOrEqual(0);
            expect(index).toBeLessThanOrEqual(36);
            expect(index < 29 || index > 31).toBe(true);
            expect(Number.isInteger(index)).toBe(true);
        }
    });

    it('maps 808 kick to index 13 and 909 kick to 14', () => {
        expect(TOASTER_ENGINE_MAP['kick-808']).toBe(13);
        expect(TOASTER_ENGINE_MAP['kick-909']).toBe(14);
    });

    it('maps FM Kick to wire ID 36 for both legacy and named modal kits', () => {
        expect(getToasterEngineId('fm-kick', undefined)).toBe(36);
        expect(getToasterEngineId('fm-kick', 'named')).toBe(36);
    });

    it('maps CR-78 engines to indices 27-28', () => {
        expect(TOASTER_ENGINE_MAP['cr78-drum']).toBe(27);
        expect(TOASTER_ENGINE_MAP['cr78-metallic']).toBe(28);
    });

    it('keeps acoustic articulations distinct from the legacy shaker and rimshot', () => {
        expect(TOASTER_ENGINE_MAP.shaker).toBe(11);
        expect(TOASTER_ENGINE_MAP.rimshot).toBe(25);
        expect(TOASTER_ENGINE_MAP.brush).toBe(34);
        expect(TOASTER_ENGINE_MAP['cross-stick']).toBe(35);
    });

    it('maps generic analog voices to indices 0-6', () => {
        expect(TOASTER_ENGINE_MAP['kick-analog']).toBe(0);
        expect(TOASTER_ENGINE_MAP['snare-analog']).toBe(1);
        expect(TOASTER_ENGINE_MAP.tom).toBe(5);
        expect(TOASTER_ENGINE_MAP.cymbal).toBe(6);
    });

    it('maps all three tom-808 variants to distinct indices in the 808 range', () => {
        const low = TOASTER_ENGINE_MAP['tom-808-low'];
        const mid = TOASTER_ENGINE_MAP['tom-808-mid'];
        const high = TOASTER_ENGINE_MAP['tom-808-high'];

        expect(low).toBe(20);
        expect(mid).toBe(21);
        expect(high).toBe(22);
        // Distinct indices — no collision.
        expect(new Set([low, mid, high]).size).toBe(3);
    });

    it.each([
        ['modal-tabla', 7],
        ['modal-bongo', 29],
        ['modal-woodblock', 30],
        ['modal-metal', 31],
    ] as const)('selects %s only for kits with named modal voicing', (engine, namedId) => {
        expect(getToasterEngineId(engine, 'named')).toBe(namedId);
        expect(getToasterEngineId(engine, undefined)).toBe(7);
    });

    it.each([
        ['conga-808-low', 32],
        ['conga-808-high', 33],
    ] as const)('maps %s independently of the kit modal setting', (engine, id) => {
        expect(getToasterEngineId(engine, 'named')).toBe(id);
        expect(getToasterEngineId(engine, undefined)).toBe(id);
    });

    it('maps hihat-closed and hihat-open to the same 808 hihat index (16)', () => {
        expect(TOASTER_ENGINE_MAP['hihat-closed']).toBe(16);
        expect(TOASTER_ENGINE_MAP['hihat-open']).toBe(16);
    });

    it('maps clap variants to distinct circuit-faithful indices', () => {
        expect(TOASTER_ENGINE_MAP.clap).toBe(18);
        expect(TOASTER_ENGINE_MAP['clap-909']).toBe(19);
        expect(TOASTER_ENGINE_MAP.clap).not.toBe(TOASTER_ENGINE_MAP['clap-909']);
    });
});
