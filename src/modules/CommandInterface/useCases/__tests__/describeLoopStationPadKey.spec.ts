import { describe, expect, it } from 'vitest';

import { describeLoopStationPadKey } from '../describeLoopStationPadKey';

import type { ShortcutStoreState } from '../../stores/shortcutStore';

function shortcutsWith(defaultKey: string, customKeys?: string[]): ShortcutStoreState {
    const id = 'loopStation.pad.r1c2.play';
    const customMappings: ShortcutStoreState['customMappings'] = {};
    if (customKeys) {
        customMappings[id] = customKeys;
    }
    return {
        definitions: [
            {
                id,
                label: 'Loop Station: Play row 2 col 3',
                category: 'transport',
                defaultKeys: [defaultKey],
                action: { type: 'callback', id: 'loopStationPad.play.r1c2' },
            },
        ],
        customMappings,
    };
}

const pad = { row: 1, column: 2 };

describe('describeLoopStationPadKey', () => {
    it('names the default key of the pad at that row and column', () => {
        expect(describeLoopStationPadKey({ shortcuts: shortcutsWith('e'), ...pad })).toEqual({
            label: 'E',
            ariaKeyShortcuts: 'E',
        });
    });

    it.each([
        { combo: 'shift+p', label: '⇧ P', aria: 'Shift+P' },
        { combo: 'alt+shift+p', label: '⌥ ⇧ P', aria: 'Alt+Shift+P' },
        { combo: 'mod+,', label: '⌘ ,', aria: 'Meta+, Control+,' },
        { combo: 'Space', label: 'Space', aria: 'Space' },
        { combo: '+', label: '+', aria: 'Plus' },
    ])('names a key rebound to $combo', ({ combo, label, aria }) => {
        expect(describeLoopStationPadKey({ shortcuts: shortcutsWith('e', [combo]), ...pad })).toEqual({
            label,
            ariaKeyShortcuts: aria,
        });
    });

    it('names no key for a pad whose key was taken away', () => {
        expect(describeLoopStationPadKey({ shortcuts: shortcutsWith('e', []), ...pad })).toBeNull();
    });

    it.each([
        { row: 4, column: 0 },
        { row: 0, column: 8 },
    ])('names no key where none reaches, at row $row column $column', ({ row, column }) => {
        expect(describeLoopStationPadKey({ shortcuts: shortcutsWith('e'), row, column })).toBeNull();
    });
});
