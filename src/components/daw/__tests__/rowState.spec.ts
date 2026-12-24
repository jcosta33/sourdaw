import { describe, expect, it } from 'vitest';

import {
    CHOICE_HOVER_CLASS_NAME,
    HOVER_ROW_CLASS_NAME,
    hoverRowClassName,
    MULTI_SELECT_ROW_CLASS_NAMES,
    PICK_ONE_ROW_CLASS_NAMES,
} from '../rowState';

const classesOf = (names: string): string[] => names.split(' ');

describe('chosen rows lie flat', () => {
    it('gives a pick-one chosen row the quiet fill and the bright label, with no pressed recess', () => {
        expect(PICK_ONE_ROW_CLASS_NAMES.selected).toBe('bg-choice-fill daw-forced-on text-choice');
    });

    it('gives a multi-select chosen row the same quiet fill, with no pressed recess', () => {
        expect(classesOf(MULTI_SELECT_ROW_CLASS_NAMES.selected)).toEqual(
            expect.arrayContaining(['bg-choice-fill', 'daw-forced-on'])
        );
        expect(classesOf(MULTI_SELECT_ROW_CLASS_NAMES.selected)).not.toContain('daw-recess');
    });

    it('hovers a choice row with the half fill and the bright label, and a plain row with the surface hover', () => {
        expect(hoverRowClassName('pick-one')).toBe(CHOICE_HOVER_CLASS_NAME);
        expect(hoverRowClassName('multi-select')).toBe(CHOICE_HOVER_CLASS_NAME);
        expect(hoverRowClassName('none')).toBe(HOVER_ROW_CLASS_NAME);
    });
});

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
