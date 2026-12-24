import { describe, expect, it } from 'vitest';

import { MULTI_SELECT_ROW_CLASS_NAMES, PICK_ONE_ROW_CLASS_NAMES } from '../rowState';

const classesOf = (names: string): string[] => names.split(' ');

describe('row selection under forced colours', () => {
    it.each([
        ['pick-one', PICK_ONE_ROW_CLASS_NAMES],
        ['multi-select', MULTI_SELECT_ROW_CLASS_NAMES],
    ])('marks the selected %s row with the Highlight foot', (_, names) => {
        expect(classesOf(names.selected)).toContain('daw-forced-on');
        expect(classesOf(names.selected)).not.toContain('daw-forced-reserve');
    });

    it.each([
        ['pick-one', PICK_ONE_ROW_CLASS_NAMES],
        ['multi-select', MULTI_SELECT_ROW_CLASS_NAMES],
    ])('reserves the same foot on an idle %s row so the text does not move', (_, names) => {
        expect(classesOf(names.idle)).toContain('daw-forced-reserve');
        expect(classesOf(names.idle)).not.toContain('daw-forced-on');
    });
});
