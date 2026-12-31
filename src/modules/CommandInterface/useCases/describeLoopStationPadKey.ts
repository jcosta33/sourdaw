import { parseShortcutCombo, type ShortcutCombo } from '../models/ShortcutCombo';

import { formatShortcutCombo } from './formatShortcutCombo';

import type { ShortcutStoreState } from '../stores/shortcutStore';

type DescribeLoopStationPadKeyInput = {
    shortcuts: Pick<ShortcutStoreState, 'definitions' | 'customMappings'>;
    row: number;
    column: number;
};

type LoopStationPadKeyName = {
    /** The keycap text every view shows for the binding. */
    label: string;
    /** The same binding as `aria-keyshortcuts` spells it. */
    ariaKeyShortcuts: string;
};

const ARIA_KEY_NAMES: Record<string, string> = { ' ': 'Space', '+': 'Plus' };

function spellForAria({ key, mod, shift, alt }: ShortcutCombo): string {
    const capital = key.toUpperCase();
    const typed = key.length === 1 ? capital : key;
    const name = ARIA_KEY_NAMES[key] ?? typed;
    const held: string[] = [];
    if (alt) {
        held.push('Alt');
    }
    if (shift) {
        held.push('Shift');
    }
    function spell(modifiers: string[]): string {
        return [...modifiers, name].join('+');
    }

    // `mod` is either platform key, so both presses are named.
    if (mod) {
        return `${spell(['Meta', ...held])} ${spell(['Control', ...held])}`;
    }
    return spell(held);
}

/** The key that plays the Loop Station pad at this row and column, or null where no key does. */
export function describeLoopStationPadKey({
    shortcuts,
    row,
    column,
}: DescribeLoopStationPadKeyInput): LoopStationPadKeyName | null {
    const definitionId = `loopStation.pad.r${row}c${column}.play`;
    const definition = shortcuts.definitions.find(({ id }) => id === definitionId);
    if (!definition) {
        return null;
    }
    const [combo] = shortcuts.customMappings[definitionId] ?? definition.defaultKeys;
    if (combo === undefined) {
        return null;
    }
    const parsed = parseShortcutCombo(combo);
    if (!parsed) {
        return null;
    }
    return { label: formatShortcutCombo(combo), ariaKeyShortcuts: spellForAria(parsed) };
}
