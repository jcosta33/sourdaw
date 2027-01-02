import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import {
    defaultSetlistState,
    projectSetlistCursor,
    sanitizeSetlistState,
    setlistStore,
    type SetlistItem,
} from '../setlistStore';

function validItem(overrides: Partial<SetlistItem> = {}): SetlistItem {
    return {
        id: 'sli-1',
        name: 'Opener',
        projectPath: null,
        bpm: 120,
        timeSignature: { numerator: 4, denominator: 4 },
        estimatedDuration: 180,
        notes: '',
        programChange: { channel: 0, program: 1 },
        color: 'oklch(0.42 0.08 200)',
        autoStop: true,
        gapSeconds: 2,
        markers: [{ beatOffset: 8, name: 'Chorus' }],
        ...overrides,
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('setlistStore', () => {
    beforeEach(() => {
        setlistStore.set({ ...defaultSetlistState, items: [] });
    });

    it('should have the documented default state', () => {
        expect(setlistStore.value).toEqual({
            name: 'Untitled Setlist',
            items: [],
            currentIndex: 0,
            autoAdvance: false,
            countInBars: 1,
        });
    });

    it('should update state', () => {
        setlistStore.update((state) => ({ ...state!, name: 'Tour 2026' }));
        expect(setlistStore.value?.name).toBe('Tour 2026');
    });

    it('should replace the whole state on set, not merge it', () => {
        setlistStore.set({
            name: 'Reset',
            items: [],
            currentIndex: 0,
            autoAdvance: true,
            countInBars: 4,
        });

        expect(setlistStore.value).toEqual({
            name: 'Reset',
            items: [],
            currentIndex: 0,
            autoAdvance: true,
            countInBars: 4,
        });
    });

    it('should append an item via update without touching unrelated fields', () => {
        const song = validItem({ bpm: null, timeSignature: null, programChange: null, markers: [] });

        setlistStore.update((state) => ({ ...state!, items: [...state!.items, song] }));

        expect(setlistStore.value?.items).toEqual([song]);
        expect(setlistStore.value?.name).toBe('Untitled Setlist');
    });
});

describe('sanitizeSetlistState', () => {
    it('returns default empty state silently for undefined and warns for non-object values', () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

        expect(sanitizeSetlistState(undefined)).toEqual(defaultSetlistState);
        expect(warnSpy).not.toHaveBeenCalled();

        expect(sanitizeSetlistState('corrupt')).toEqual(defaultSetlistState);
        expect(sanitizeSetlistState(['not-an-object'])).toEqual(defaultSetlistState);
        expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it('falls back invalid top-level fields to defaults and always resets currentIndex to 0', () => {
        const sanitized = sanitizeSetlistState({
            name: 42,
            autoAdvance: 'yes',
            countInBars: -1,
            currentIndex: 5,
            items: [validItem()],
        });

        expect(sanitized).toEqual({
            name: 'Untitled Setlist',
            autoAdvance: false,
            countInBars: 1,
            currentIndex: 0,
            items: [validItem()],
        });
    });

    it('keeps valid items cloned and discards invalid items with a warning', () => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const good = validItem({ id: 'good-1', name: 'Valid Song' });

        const sanitized = sanitizeSetlistState({
            name: 'Live Set',
            autoAdvance: true,
            countInBars: 2,
            currentIndex: 3,
            items: [
                good,
                { ...good, id: 'bad-bpm', bpm: 0 },
                { ...good, id: 'bad-meter', timeSignature: { numerator: 0, denominator: 4 } },
                { ...good, id: 'bad-duration', estimatedDuration: -5 },
                { ...good, id: 'bad-pc', programChange: { channel: -1, program: 0 } },
                { ...good, id: 'bad-gap', gapSeconds: Number.NaN },
                { ...good, id: 'bad-marker', markers: [{ beatOffset: Number.POSITIVE_INFINITY, name: 'x' }] },
                'not-an-item',
            ],
        });

        expect(sanitized).toEqual({
            name: 'Live Set',
            autoAdvance: true,
            countInBars: 2,
            currentIndex: 0,
            items: [good],
        });
        expect(sanitized.items[0]).not.toBe(good);
        expect(warnSpy).toHaveBeenCalledTimes(1);
    });
});

describe('projectSetlistCursor', () => {
    it('returns 0 when the updated list is empty', () => {
        expect(projectSetlistCursor([], [validItem({ id: 'a' })], 0)).toBe(0);
    });

    it('follows the active song id across reorders and insertions', () => {
        const prev = [validItem({ id: 'a' }), validItem({ id: 'b' }), validItem({ id: 'c' })];
        const next = [validItem({ id: 'c' }), validItem({ id: 'x' }), validItem({ id: 'a' }), validItem({ id: 'b' })];

        expect(projectSetlistCursor(next, prev, 1)).toBe(3);
    });

    it('clamps prevIndex into [0, nextItems.length - 1] when the active song is no longer present', () => {
        const prev = [validItem({ id: 'a' }), validItem({ id: 'b' }), validItem({ id: 'c' })];
        const next = [validItem({ id: 'a' }), validItem({ id: 'b' })];

        expect(projectSetlistCursor(next, prev, 2)).toBe(1);
        expect(projectSetlistCursor(next, prev, -1)).toBe(0);
    });
});
