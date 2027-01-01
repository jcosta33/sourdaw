import { describe, expect, it } from 'vitest';

import { labelChainItems } from '../labelChainItems';

describe('labelChainItems', () => {
    it('returns an empty list for an empty chain', () => {
        expect(labelChainItems([], 'insert')).toEqual([]);
    });

    it('keeps a single item plain', () => {
        const items = [{ id: '1', name: 'Echo' }];
        expect(labelChainItems(items, 'insert')).toEqual([{ item: items[0], accessibleName: 'Echo' }]);
    });

    it('keeps distinct or renamed items plain', () => {
        const distinct = [
            { id: '1', name: 'Slap Echo' },
            { id: '2', name: 'Plate Reverb' },
        ];
        expect(labelChainItems(distinct, 'insert').map((entry) => entry.accessibleName)).toEqual([
            'Slap Echo',
            'Plate Reverb',
        ]);

        const renamed = [
            { id: '1', name: 'Warm Echo' },
            { id: '2', name: 'Echo' },
        ];
        expect(labelChainItems(renamed, 'insert').map((entry) => entry.accessibleName)).toEqual([
            'Warm Echo',
            'Echo',
        ]);
    });

    it('labels two duplicate inserts with 1-based chain positions', () => {
        const items = [
            { id: '1', name: 'Echo' },
            { id: '2', name: 'Echo' },
        ];
        expect(labelChainItems(items, 'insert').map((entry) => entry.accessibleName)).toEqual([
            'Echo, insert 1',
            'Echo, insert 2',
        ]);
    });

    it('uses chain position rather than occurrence count in a mixed chain', () => {
        const items = [
            { id: '1', name: 'Gate' },
            { id: '2', name: 'Echo' },
            { id: '3', name: 'Chorus' },
            { id: '4', name: 'Echo' },
        ];
        expect(labelChainItems(items, 'insert').map((entry) => entry.accessibleName)).toEqual([
            'Gate',
            'Echo, insert 2',
            'Chorus',
            'Echo, insert 4',
        ]);
    });

    it('updates accessible names automatically when a chain is reordered', () => {
        const reordered = [
            { id: '3', name: 'Chorus' },
            { id: '2', name: 'Echo' },
            { id: '4', name: 'Echo' },
        ];
        expect(labelChainItems(reordered, 'insert').map((entry) => entry.accessibleName)).toEqual([
            'Chorus',
            'Echo, insert 2',
            'Echo, insert 3',
        ]);
    });

    it('labels three duplicate items with positions 1, 2, and 3', () => {
        const items = [
            { id: '1', name: 'Echo' },
            { id: '2', name: 'Echo' },
            { id: '3', name: 'Echo' },
        ];
        expect(labelChainItems(items, 'insert').map((entry) => entry.accessibleName)).toEqual([
            'Echo, insert 1',
            'Echo, insert 2',
            'Echo, insert 3',
        ]);
    });

    it('labels duplicate MIDI effects separately with "MIDI effect"', () => {
        const items = [
            { id: '1', name: 'Arpeggiator' },
            { id: '2', name: 'Velocity' },
            { id: '3', name: 'Arpeggiator' },
        ];
        expect(labelChainItems(items, 'MIDI effect').map((entry) => entry.accessibleName)).toEqual([
            'Arpeggiator, MIDI effect 1',
            'Velocity',
            'Arpeggiator, MIDI effect 3',
        ]);
    });

    it('starts every accessible name with the item name', () => {
        const items = [
            { id: '1', name: 'Gate' },
            { id: '2', name: 'Echo' },
            { id: '3', name: 'Echo' },
        ];
        const result = labelChainItems(items, 'insert');
        for (const entry of result) {
            expect(entry.accessibleName.startsWith(entry.item.name)).toBe(true);
        }
    });

    it('compares names with case-sensitive exact equality', () => {
        const items = [
            { id: '1', name: 'Echo' },
            { id: '2', name: 'echo' },
        ];
        expect(labelChainItems(items, 'insert').map((entry) => entry.accessibleName)).toEqual(['Echo', 'echo']);
    });

    it('preserves original item object references', () => {
        const items = [
            { id: '1', name: 'Echo' },
            { id: '2', name: 'Echo' },
        ];
        const result = labelChainItems(items, 'insert');
        expect(result[0]?.item).toBe(items[0]);
        expect(result[1]?.item).toBe(items[1]);
    });
});
