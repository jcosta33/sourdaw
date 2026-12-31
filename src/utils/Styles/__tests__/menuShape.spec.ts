import { describe, it, expect } from 'vitest';

import {
    MENU_CONTROL_ROW_CLASS_NAME,
    MENU_ENTRY_CLASS_NAME,
    MENU_ENTRY_TONE_CLASS_NAME,
    MENU_MARGIN_SLOT_CLASS_NAME,
    MENU_PANEL_CLASS_NAME,
    MENU_SEPARATOR_CLASS_NAME,
} from '../menuShape';

describe('menuShape', () => {
    it('insets a panel 5px so its 4px padding plus the 1px border matches the drawn sheet', () => {
        expect(MENU_PANEL_CLASS_NAME).toBe('rounded-[5px] p-1');
    });

    it('gives every entry the same height and label start, ticked or not', () => {
        expect(MENU_ENTRY_CLASS_NAME).toBe(
            'relative min-h-[26px] justify-start rounded-[3px] py-[5px] pl-[26px] pr-2 text-xs focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid disabled:text-label-unavailable disabled:opacity-100 forced-colors:disabled:text-[GrayText] forced-colors:disabled:[&_*]:text-[GrayText] forced-colors:data-[disabled]:text-[GrayText] forced-colors:data-[disabled]:[&_*]:text-[GrayText]'
        );
    });

    it('hands a disabled entry and everything in it to the system grey under forced colours', () => {
        expect(MENU_ENTRY_CLASS_NAME.split(' ')).toEqual(
            expect.arrayContaining([
                'forced-colors:disabled:text-[GrayText]',
                'forced-colors:disabled:[&_*]:text-[GrayText]',
                'forced-colors:data-[disabled]:text-[GrayText]',
                'forced-colors:data-[disabled]:[&_*]:text-[GrayText]',
            ])
        );
    });

    it('draws a 1px focus ring in the ring colour on keyboard focus, at full strength, in place of the browser outline', () => {
        expect(MENU_ENTRY_CLASS_NAME.split(' ')).toEqual(
            expect.arrayContaining([
                'focus-visible:outline-1',
                'focus-visible:-outline-offset-1',
                'focus-visible:outline-ring',
                'focus-visible:outline-solid',
            ])
        );
    });

    it('rests an entry in the secondary colour and raises it to the primary one on hover, focus and open', () => {
        expect(MENU_ENTRY_TONE_CLASS_NAME.split(' ')).toEqual([
            'text-text-secondary',
            'hover:text-text-primary',
            'focus-visible:text-text-primary',
            'data-[state=open]:text-text-primary',
        ]);
    });

    it('places the tick or icon slot in the left margin, centred on both axes, 12px square', () => {
        expect(MENU_MARGIN_SLOT_CLASS_NAME).toBe(
            'absolute left-[7px] top-1/2 flex size-3 -translate-y-1/2 items-center justify-center'
        );
    });

    it('draws separators as one hairline with no shadow bevel', () => {
        expect(MENU_SEPARATOR_CLASS_NAME).toBe('-mx-1 my-[5px] h-px bg-border-soft');
    });

    it('lays out a control row at the same label start as an entry', () => {
        expect(MENU_CONTROL_ROW_CLASS_NAME).toBe('flex h-8 items-center gap-2.5 pl-[26px] pr-2');
    });
});
