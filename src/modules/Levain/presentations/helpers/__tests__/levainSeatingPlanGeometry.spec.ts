import { describe, expect, it } from 'vitest';

import {
    LEVAIN_PLAN_HEIGHT,
    LEVAIN_PLAN_WIDTH,
    LEVAIN_SEATING_FAMILIES,
    LEVAIN_SEATING_GROUPS,
    LEVAIN_SEATING_WEDGES,
    matchesSeatingFilter,
} from '../levainSeatingPlanGeometry';

const EXPECTED_RECORDING_COUNTS = [
    ['violin-1', 'Solo Violin', 'Strings', 161],
    ['violin-2', 'Violins II', 'Strings', 131],
    ['viola', 'Violas', 'Strings', 120],
    ['cello', 'Cellos', 'Strings', 131],
    ['double-bass', 'Basses', 'Strings', 108],
    ['piccolo', 'Piccolo', 'Woodwinds', 10],
    ['flute', 'Flutes', 'Woodwinds', 61],
    ['oboe', 'Oboes', 'Woodwinds', 69],
    ['clarinet', 'Clarinets', 'Woodwinds', 97],
    ['bassoon', 'Bassoons', 'Woodwinds', 71],
    ['horn', 'Horns', 'Brass', 83],
    ['trumpet', 'Trumpets', 'Brass', 88],
    ['trombone', 'Trombones', 'Brass', 86],
    ['tuba', 'Tuba', 'Brass', 87],
    ['glockenspiel', 'Glockenspiel', 'Percussion', 6],
    ['timpani', 'Timpani', 'Percussion', 28],
    ['marimba', 'Marimba', 'Percussion', 10],
] as const;

describe('levainSeatingPlanGeometry', () => {
    it('defines the 760x400 plan dimensions and 4 families after All', () => {
        expect(LEVAIN_PLAN_WIDTH).toBe(760);
        expect(LEVAIN_PLAN_HEIGHT).toBe(400);
        expect(LEVAIN_SEATING_FAMILIES).toEqual(['All', 'Strings', 'Woodwinds', 'Brass', 'Percussion']);
        expect(LEVAIN_SEATING_GROUPS.map((group) => group.family)).toEqual([
            'Strings',
            'Woodwinds',
            'Brass',
            'Percussion',
        ]);
    });

    it('includes all 17 recorded instruments in ring order without Harp', () => {
        const actual = LEVAIN_SEATING_WEDGES.map((wedge) => [wedge.id, wedge.name, wedge.family, wedge.dots.length]);
        expect(actual).toEqual(EXPECTED_RECORDING_COUNTS);
        expect(LEVAIN_SEATING_WEDGES.some((wedge) => wedge.id === 'harp')).toBe(false);
    });

    it('computes non-empty paths, articulation summaries, and in-bounds tip anchors for every wedge', () => {
        for (const wedge of LEVAIN_SEATING_WEDGES) {
            expect(wedge.wedgePath.length, wedge.id).toBeGreaterThan(0);
            expect(wedge.labelPath.length, wedge.id).toBeGreaterThan(0);
            expect(wedge.articulationSummary.length, wedge.id).toBeGreaterThan(0);
            expect(wedge.tipAnchor.x, wedge.id).toBeGreaterThan(0);
            expect(wedge.tipAnchor.x, wedge.id).toBeLessThan(LEVAIN_PLAN_WIDTH);
            expect(wedge.tipAnchor.y, wedge.id).toBeGreaterThan(0);
            expect(wedge.tipAnchor.y, wedge.id).toBeLessThan(LEVAIN_PLAN_HEIGHT);
        }
    });

    it('filters wedges by family and case-insensitive trimmed search', () => {
        const clarinet = LEVAIN_SEATING_WEDGES.find((wedge) => wedge.id === 'clarinet')!;
        const trumpet = LEVAIN_SEATING_WEDGES.find((wedge) => wedge.id === 'trumpet')!;

        expect(matchesSeatingFilter(clarinet, 'All', '')).toBe(true);
        expect(matchesSeatingFilter(clarinet, 'Woodwinds', '')).toBe(true);
        expect(matchesSeatingFilter(clarinet, 'Brass', '')).toBe(false);
        expect(matchesSeatingFilter(clarinet, 'All', '  clari ')).toBe(true);
        expect(matchesSeatingFilter(clarinet, 'All', 'woodwinds')).toBe(true);
        expect(matchesSeatingFilter(clarinet, 'Woodwinds', 'trumpet')).toBe(false);
        expect(matchesSeatingFilter(trumpet, 'Brass', 'brass')).toBe(true);
    });
});
