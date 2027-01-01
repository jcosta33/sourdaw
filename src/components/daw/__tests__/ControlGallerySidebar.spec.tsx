import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ControlGallery } from '../ControlGallery';

describe('ControlGallery sidebar controls', () => {
    it('shows the sidebar controls, which answer to the pointer', () => {
        render(<ControlGallery tokenCss="" />);
        const section = within(screen.getByRole('region', { name: 'Sidebar controls' }));

        expect(section.getByRole('textbox', { name: 'Sidebar field' })).toHaveValue('1.5 beats');
        expect(section.getByRole('textbox', { name: 'Disabled sidebar field' })).toBeDisabled();
        expect(section.getByRole('combobox', { name: 'Sidebar dropdown' })).toHaveValue('repitch');
        expect(section.getByRole('combobox', { name: 'Disabled sidebar dropdown' })).toBeDisabled();

        expect(section.getByRole('combobox', { name: 'Slot dropdown' })).toHaveValue('repitch');
        expect(section.getByRole('combobox', { name: 'Disabled slot dropdown' })).toBeDisabled();
        expect(section.getByRole('combobox', { name: 'Mode' })).toHaveValue('repitch');
        expect(section.getByRole('combobox', { name: 'Model' })).toBeDisabled();

        const icons = within(section.getByRole('radiogroup', { name: 'Icon segments' }));
        expect(icons.getByRole('radio', { name: 'Audio' }).querySelector('svg')).not.toBeNull();
        expect(icons.getByRole('radio', { name: 'Stems' })).toHaveAccessibleDescription(
            'Select an audio clip to split it into stems.'
        );
        expect(section.getByRole('radiogroup', { name: 'Content segments' })).toHaveClass('w-fit');

        const held = within(section.getByRole('radiogroup', { name: 'Locked segments' })).getByRole('radio', {
            name: 'Held',
        });
        expect(held).toBeChecked();
        expect(held).toBeDisabled();
        expect(held).toHaveAccessibleDescription('Locked while recording.');
        expect(held).toHaveClass('text-choice', 'bg-choice-fill');

        const group = within(section.getByRole('radiogroup', { name: 'Sidebar segments' }));
        expect(group.getByRole('radio', { name: 'Difference' })).toBeDisabled();
        fireEvent.click(group.getByRole('radio', { name: 'Denoised' }));
        expect(group.getByRole('radio', { name: 'Denoised' })).toBeChecked();

        const folded = section.getByRole('button', { name: 'Timing 1/16 swing' });
        expect(folded).toHaveAttribute('aria-expanded', 'false');
        fireEvent.click(folded);
        expect(folded).toHaveAttribute('aria-expanded', 'true');
        expect(section.getByRole('button', { name: 'Shaping' })).toHaveAttribute('aria-expanded', 'true');

        expect(section.getAllByRole('button', { name: /^Sidebar / })).toHaveLength(9);
        expect(section.getAllByRole('slider').map((slider) => slider.getAttribute('aria-label'))).toEqual([
            'Attack',
            'Decay',
            'Sustain',
            'Release',
        ]);
    });
});
