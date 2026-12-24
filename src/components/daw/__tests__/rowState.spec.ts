import { describe, expect, it } from 'vitest';

import { MULTI_SELECT_ROW_CLASS_NAMES, PICK_ONE_ROW_CLASS_NAMES } from '../rowState';

const classesOf = (names: string): string[] => names.split(' ');

describe('row selection under forced colours', () => {
    it.each([
        ['pick-one', PICK_ONE_ROW_CLASS_NAMES],
        ['multi-select', MULTI_SELECT_ROW_CLASS_NAMES],
    ])('marks the selected %s row with the Highlight foot', (_, names) => {
        expect(classesOf(names.selected)).toContain('daw-forced-on');
    });

    it.each([
        ['pick-one', PICK_ONE_ROW_CLASS_NAMES],
        ['multi-select', MULTI_SELECT_ROW_CLASS_NAMES],
    ])('leaves an idle %s row without a foot', (_, names) => {
        expect(classesOf(names.idle)).not.toContain('daw-forced-on');
    });
});
