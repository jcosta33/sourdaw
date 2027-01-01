import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DawStatusSelect } from '../DawStatusSelect';

const spyOnShowPicker = (select: HTMLElement) => {
    const showPicker = vi.fn();
    Object.defineProperty(select, 'showPicker', { configurable: true, value: showPicker });
    return showPicker;
};

describe('DawStatusSelect', () => {
    it('renders a standard slot select when status is omitted', () => {
        render(
            <DawStatusSelect aria-label="MIDI input device" defaultValue="a">
                <option value="a">Select a device...</option>
            </DawStatusSelect>
        );

        const select = screen.getByRole('combobox', { name: 'MIDI input device' });
        expect(select).toHaveClass(
            'daw-recess',
            'h-[26px]',
            'pl-[9px]',
            'pr-[24px]',
            'daw-select-chevron',
            '[--select-chevron-inset:8px]'
        );
    });

    it('renders the status word with its tone class and places the chevron on the outer recess', () => {
        render(
            <DawStatusSelect
                aria-label="MIDI input device"
                status={{ text: 'Connected', tone: 'success' }}
                defaultValue="a"
            >
                <option value="a">Lark 49</option>
            </DawStatusSelect>
        );
        const select = screen.getByRole('combobox', { name: 'MIDI input device' });
        const status = screen.getByText('Connected');
        const recess = select.parentElement;

        expect(status).toHaveClass('text-state-success', 'text-[11px]', 'leading-[15px]', 'pr-2');
        expect(recess).toHaveClass('daw-recess', 'daw-select-chevron', '[--select-chevron-inset:8px]', 'pr-[24px]');
        expect(select).toHaveClass('appearance-none', 'forced-colors:appearance-auto', 'pl-[9px]', 'pr-1.5');
        expect(select.nextElementSibling).toBe(status);
    });

    it('defaults the status tone to neutral', () => {
        render(
            <DawStatusSelect aria-label="Device" status={{ text: 'Idle' }} defaultValue="a">
                <option value="a">A</option>
            </DawStatusSelect>
        );

        expect(screen.getByText('Idle')).toHaveClass('text-text-tertiary');
    });

    it('opens the list and takes focus on a press on the status or outer recess', () => {
        render(
            <DawStatusSelect aria-label="Device" status={{ text: 'Connected', tone: 'success' }} defaultValue="a">
                <option value="a">A</option>
            </DawStatusSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Device' });
        const status = screen.getByText('Connected');
        const recess = select.parentElement;
        if (!recess) {
            throw new TypeError('Expected recess wrapper');
        }
        const showPicker = spyOnShowPicker(select);

        const statusUnclaimed = fireEvent.mouseDown(status);
        expect(statusUnclaimed).toBe(false);
        expect(showPicker).toHaveBeenCalledTimes(1);
        expect(select).toHaveFocus();

        select.blur();
        const recessUnclaimed = fireEvent.mouseDown(recess);
        expect(recessUnclaimed).toBe(false);
        expect(showPicker).toHaveBeenCalledTimes(2);
        expect(select).toHaveFocus();
    });

    it('ignores a press on the status when disabled or on a secondary button', () => {
        const { unmount } = render(
            <DawStatusSelect
                aria-label="Device"
                status={{ text: 'Unavailable', tone: 'danger' }}
                disabled
                defaultValue="a"
            >
                <option value="a">A</option>
            </DawStatusSelect>
        );
        const disabledSelect = screen.getByRole('combobox', { name: 'Device' });
        const disabledShowPicker = spyOnShowPicker(disabledSelect);
        fireEvent.mouseDown(screen.getByText('Unavailable'));
        expect(disabledShowPicker).not.toHaveBeenCalled();
        expect(disabledSelect).not.toHaveFocus();
        unmount();

        render(
            <DawStatusSelect aria-label="Device" status={{ text: 'Check', tone: 'warning' }} defaultValue="a">
                <option value="a">A</option>
            </DawStatusSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Device' });
        const showPicker = spyOnShowPicker(select);
        fireEvent.mouseDown(screen.getByText('Check'), { button: 2 });
        expect(showPicker).not.toHaveBeenCalled();
        expect(screen.getByText('Check')).toHaveClass('text-state-warning');
    });
});
