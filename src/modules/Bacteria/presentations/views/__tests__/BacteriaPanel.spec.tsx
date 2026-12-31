import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { bacteriaStore, DEFAULT_BACTERIA_STATE } from '../../../stores/bacteriaStore';
import { BacteriaPanel } from '../BacteriaPanel';

const tab = (name: string): HTMLElement =>
    within(screen.getByRole('tablist', { name: 'Bacteria sections' })).getByRole('tab', { name });

describe('BacteriaPanel', () => {
    beforeEach(() => {
        bacteriaStore.set({});
    });

    it('renders all three gain staging knobs and one set of band meters', () => {
        render(<BacteriaPanel deviceId="dev-1" />);

        for (const name of ['Input', 'Output', 'Mix']) {
            expect(screen.getByRole('slider', { name })).toBeInTheDocument();
        }
        expect(screen.getByText('Band energy')).toBeInTheDocument();
    });

    it('stands the signal path and the band strips in Signal once each', () => {
        render(<BacteriaPanel deviceId="dev-1" />);

        expect(screen.getAllByRole('grid', { name: 'Signal path' })).toHaveLength(1);
        expect(screen.getAllByRole('grid', { name: 'Bands' })).toHaveLength(1);
        expect(screen.getByText('Band cards')).toBeInTheDocument();
    });

    it.each([1, 2, 3, 4, 5] as const)('opens on Signal and keeps the tabs local for legacy level %s', (uiLevel) => {
        bacteriaStore.set({ 'dev-1': { ...DEFAULT_BACTERIA_STATE, uiLevel } });
        render(<BacteriaPanel deviceId="dev-1" />);

        expect(tab('Signal')).toHaveAttribute('aria-selected', 'true');
        fireEvent.click(tab('Motion'));
        expect(tab('Motion')).toHaveAttribute('aria-selected', 'true');
        expect(screen.getByRole('button', { name: 'Presets' })).toBeVisible();
        expect(bacteriaStore.value?.['dev-1']?.uiLevel).toBe(uiLevel);
    });

    it('moves along the tabs by arrow, Home and End, and shows the one that is activated in the tab panel', () => {
        render(<BacteriaPanel deviceId="dev-1" />);
        const panel = screen.getByRole('tabpanel', { name: 'Signal' });
        expect(tab('Signal')).toHaveAttribute('aria-controls', panel.id);
        tab('Signal').focus();

        fireEvent.keyDown(tab('Signal'), { key: 'ArrowRight' });

        expect(tab('Motion')).toHaveFocus();
        expect(tab('Signal')).toHaveAttribute('aria-selected', 'true');

        // Enter and Space reach a button as its click.
        fireEvent.click(tab('Motion'));

        expect(screen.getByRole('tabpanel', { name: 'Motion' })).toBe(panel);
        expect(within(panel).getByRole('group', { name: 'Morph snapshots' })).toBeInTheDocument();
        expect(within(panel).getByRole('slider', { name: 'Speed' })).toBeInTheDocument();
        expect(within(panel).getByText('Source dock')).toBeInTheDocument();

        fireEvent.keyDown(tab('Motion'), { key: 'End' });
        expect(tab('Shapes')).toHaveFocus();
        fireEvent.click(tab('Shapes'));

        expect(within(panel).getByRole('heading', { name: 'Drive curve' })).toBeInTheDocument();
        expect(within(panel).getByRole('heading', { name: 'Spectral gate' })).toBeInTheDocument();

        fireEvent.keyDown(tab('Shapes'), { key: 'Home' });
        expect(tab('Signal')).toHaveFocus();
    });

    it('names the four Shapes editors by a heading and their screens', () => {
        render(<BacteriaPanel deviceId="dev-1" />);

        fireEvent.click(tab('Shapes'));

        const editors = [
            ['Drive curve', 'Drive transfer curve'],
            ['Drawn LFO', 'Drawn LFO shape'],
            ['Step pattern', 'Step values'],
            ['Spectral gate', 'Spectral gate bins'],
        ] as const;
        const headings = within(screen.getByRole('tabpanel', { name: 'Shapes' })).getAllByRole('heading');
        expect(headings.map((heading) => heading.textContent)).toEqual(editors.map(([heading]) => heading));
        for (const [heading, drawing] of editors) {
            const group = screen.getByRole('group', { name: heading });
            expect(within(group).getByRole('img', { name: drawing })).toBeInTheDocument();
        }
        expect(screen.getByRole('group', { name: 'Step pattern' })).toHaveTextContent('16 steps');
    });

    it('opens a newly chosen tab at its top and leaves the chosen one where it was', () => {
        render(<BacteriaPanel deviceId="dev-1" />);
        const controls = screen.getByRole('region', { name: 'Bacteria controls' });
        controls.scrollTop = 120;

        fireEvent.click(tab('Signal'));

        expect(controls.scrollTop).toBe(120);

        fireEvent.click(tab('Motion'));

        expect(screen.getByRole('region', { name: 'Bacteria controls' })).toBe(controls);
        expect(controls.scrollTop).toBe(0);
    });

    it('clears the window width handle with its scroller, except on Shapes, which fills the window', () => {
        render(<BacteriaPanel deviceId="dev-1" />);
        const controls = screen.getByRole('region', { name: 'Bacteria controls' });

        expect(controls).toHaveClass('device-window-scroller');

        fireEvent.click(tab('Motion'));
        expect(controls).toHaveClass('device-window-scroller');

        fireEvent.click(tab('Shapes'));
        expect(controls).not.toHaveClass('device-window-scroller');

        fireEvent.click(tab('Signal'));
        expect(controls).toHaveClass('device-window-scroller');
    });

    it('preserves Band 6 and Body across the tabs', () => {
        bacteriaStore.set({
            'dev-1': {
                ...DEFAULT_BACTERIA_STATE,
                patch: { ...DEFAULT_BACTERIA_STATE.patch, bandCount: 6 },
            },
        });
        render(<BacteriaPanel deviceId="dev-1" />);

        // The chips are toggles; the signal path's lane of the same name is not.
        fireEvent.click(screen.getByRole('button', { name: 'Band 6', pressed: false }));
        fireEvent.click(screen.getByRole('button', { name: 'Body' }));
        expect(screen.getByRole('group', { name: 'Body' })).toBeInTheDocument();
        expect(
            within(screen.getByRole('grid', { name: 'Bands' })).getByRole('row', { name: 'Band 6' })
        ).toHaveAttribute('aria-selected', 'true');

        fireEvent.click(tab('Motion'));
        expect(screen.getByRole('slider', { name: 'Speed' })).toBeInTheDocument();

        fireEvent.click(tab('Signal'));
        expect(screen.getByRole('button', { name: 'Band 6', pressed: true })).toBeInTheDocument();
        expect(
            within(screen.getByRole('grid', { name: 'Bands' })).getByRole('row', { name: 'Band 6' })
        ).toHaveAttribute('aria-selected', 'true');
        // The module's own key carries the same name, inside the module's group.
        const module = screen.getByRole('group', { name: 'Band 6 Body' });
        const chips = screen.getAllByRole('button', { name: 'Body' }).filter((key) => !module.contains(key));
        expect(chips).toHaveLength(1);
        expect(chips[0]).toHaveAttribute('aria-pressed', 'true');
    });
});
