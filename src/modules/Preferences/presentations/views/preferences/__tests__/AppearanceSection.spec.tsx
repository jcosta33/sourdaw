import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { defaultPreferences } from '../../../../models/Preferences';
import { AppearanceSection } from '../AppearanceSection';

vi.mock('#/components/ui/slider', () => ({
    Slider: ({
        value,
        onValueChange,
        onValueCommit,
        max,
        'aria-label': ariaLabel,
        'aria-describedby': ariaDescribedBy,
    }: {
        value: number[];
        onValueChange: (values: number[]) => void;
        onValueCommit?: (values: number[]) => void;
        max?: number;
        'aria-label'?: string;
        'aria-describedby'?: string;
    }) => (
        <>
            <input
                type="range"
                aria-label={ariaLabel}
                aria-describedby={ariaDescribedBy}
                value={value[0]}
                max={max}
                onChange={(event) => onValueChange([Number(event.target.value)])}
            />
            <button type="button" onClick={() => onValueCommit?.(value)}>
                Commit UI Scale
            </button>
        </>
    ),
}));

describe('AppearanceSection', () => {
    beforeEach(() => {
        document.documentElement.classList.remove('dark', 'light');
        document.documentElement.style.colorScheme = '';
        document.head.innerHTML = '<meta name="theme-color" content="#000000" />';
    });

    it('marks the active theme as chosen', () => {
        render(<AppearanceSection prefs={{ ...defaultPreferences, theme: 'dark' }} update={vi.fn()} />);

        expect(screen.getByRole('radio', { name: 'Dark' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'System' })).not.toBeChecked();
        expect(screen.getByRole('radio', { name: 'Light' })).not.toBeChecked();
    });

    it('lets the user return to system appearance', () => {
        const update = vi.fn();
        render(<AppearanceSection prefs={{ ...defaultPreferences, theme: 'dark' }} update={update} />);

        fireEvent.click(screen.getByRole('radio', { name: 'System' }));

        expect(update).toHaveBeenCalledWith({ theme: 'system' });
    });

    it('describes the UI scale slider with when a change applies', () => {
        render(<AppearanceSection prefs={defaultPreferences} update={vi.fn()} />);

        expect(screen.getByRole('slider', { name: 'UI Scale' })).toHaveAccessibleDescription(
            'Size of the whole interface. Dragging applies it when you let go; a key press applies it at once.'
        );
    });

    it('holds the panel placements', () => {
        render(<AppearanceSection prefs={defaultPreferences} update={vi.fn()} />);

        expect(screen.getByRole('region', { name: 'Panel Placement' })).toBeInTheDocument();
    });

    it('hides the inactive colorblind mode even when saved as enabled', () => {
        render(<AppearanceSection prefs={{ ...defaultPreferences, colorblindMode: true }} update={vi.fn()} />);

        expect(screen.queryByRole('switch', { name: 'Colorblind Mode' })).not.toBeInTheDocument();
    });

    it('shows the current UI scale as a rounded percentage', () => {
        render(<AppearanceSection prefs={{ ...defaultPreferences, uiScale: 1.25 }} update={vi.fn()} />);

        expect(screen.getByText('125%')).toBeInTheDocument();
    });

    it('keeps UI scale changes local until the slider gesture commits', () => {
        const update = vi.fn();
        render(<AppearanceSection prefs={{ ...defaultPreferences, uiScale: 1 }} update={update} />);

        const slider = screen.getByRole('slider', { name: 'UI Scale' });
        fireEvent.change(slider, { target: { value: '125' } });

        expect(screen.getByText('125%')).toBeInTheDocument();
        expect(update).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'Commit UI Scale' }));

        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith({ uiScale: 1.25 });
    });

    it('syncs the local UI scale draft when preferences change externally', () => {
        const update = vi.fn();
        const { rerender } = render(
            <AppearanceSection prefs={{ ...defaultPreferences, uiScale: 1 }} update={update} />
        );

        fireEvent.change(screen.getByRole('slider', { name: 'UI Scale' }), { target: { value: '125' } });
        rerender(<AppearanceSection prefs={{ ...defaultPreferences, uiScale: 1.5 }} update={update} />);

        expect(screen.getByRole('slider', { name: 'UI Scale' })).toHaveValue('150');
        expect(screen.getByText('150%')).toBeInTheDocument();
        expect(update).not.toHaveBeenCalled();
    });
});
