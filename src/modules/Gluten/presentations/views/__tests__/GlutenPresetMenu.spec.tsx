import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { GlutenPresetMenu } from '../GlutenPresetMenu';

function openList(): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
    return screen.getByRole('dialog', { name: 'Gluten presets' });
}

function renderOpenList(presetName = 'Bus Glue'): HTMLElement {
    render(<GlutenPresetMenu deviceId="gluten-list-device" presetName={presetName} />);
    return openList();
}

function search(list: HTMLElement, term: string): void {
    fireEvent.change(within(list).getByRole('searchbox', { name: 'Search Gluten presets' }), {
        target: { value: term },
    });
}

const category = (list: HTMLElement, name: string): HTMLElement =>
    within(within(list).getByRole('group', { name: 'Preset categories' })).getByRole('button', { name });

const row = (list: HTMLElement, name: RegExp): HTMLElement => within(list).getByRole('button', { name });

describe('the Gluten preset list', () => {
    it('narrows the rows to the search and counts them', () => {
        const list = renderOpenList();
        expect(within(list).getByText('16 presets')).toBeVisible();

        search(list, 'opto');

        expect(within(list).getByText('3 presets')).toBeVisible();
        expect(row(list, /Opto Vocal/)).toBeVisible();
        expect(within(list).queryByRole('button', { name: /Bus Glue/ })).not.toBeInTheDocument();

        search(list, 'Bus Glue');

        expect(within(list).getByText('1 preset')).toBeVisible();
    });

    it('says so when nothing matches', () => {
        const list = renderOpenList();

        search(list, 'no such preset');

        expect(within(list).getByText('No presets match your search.')).toBeVisible();
        expect(within(list).getByText('0 presets')).toBeVisible();
    });

    it('narrows the rows to the one chosen category', () => {
        const list = renderOpenList();

        fireEvent.click(category(list, 'vocal'));

        expect(category(list, 'vocal')).toHaveAttribute('aria-pressed', 'true');
        expect(category(list, 'All')).toHaveAttribute('aria-pressed', 'false');
        expect(row(list, /Opto Vocal/)).toBeVisible();
        expect(within(list).queryByRole('button', { name: /Bus Glue/ })).not.toBeInTheDocument();
    });

    it('keeps the search and category while it is closed', () => {
        const list = renderOpenList();
        search(list, 'opto');
        fireEvent.click(category(list, 'vocal'));
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        expect(screen.queryByRole('dialog', { name: 'Gluten presets' })).not.toBeInTheDocument();

        const reopened = openList();

        expect(within(reopened).getByRole('searchbox', { name: 'Search Gluten presets' })).toHaveValue('opto');
        expect(category(reopened, 'vocal')).toHaveAttribute('aria-pressed', 'true');
    });

    it('prints a row as its name, settings with a minus sign, and category', () => {
        const list = renderOpenList();

        const presets = within(list).getByRole('group', { name: 'Factory presets' });
        expect(row(presets, /Bus Glue/)).toHaveTextContent('Bus GlueVCA · 4.0:1 · −18.0 dBbus');
    });

    it('marks only the current preset and scrolls the list down to it when it opens', async () => {
        const list = renderOpenList('Gentle Glue');
        const current = row(list, /Gentle Glue/);
        const scroller = current.parentElement;
        if (!scroller) {
            throw new Error('the current row must sit in the list');
        }
        // Layout this environment does not compute: a 100px list and a 24px row that starts below it.
        Object.defineProperty(scroller, 'clientHeight', { value: 100 });
        Object.defineProperty(current, 'offsetTop', { value: 200 });
        Object.defineProperty(current, 'offsetHeight', { value: 24 });

        expect(within(list).getAllByRole('button', { pressed: true })).toEqual([category(list, 'All'), current]);
        await waitFor(() => expect(scroller.scrollTop).toBe(124));
    });

    it('leaves every column in the tone of its row', () => {
        const list = renderOpenList();

        for (const column of row(list, /Gentle Glue/).children) {
            expect(column).not.toHaveClass('text-muted-foreground');
        }
    });

    it('may grow to 30rem, within the room on screen', () => {
        const list = renderOpenList();

        expect(list).toHaveClass('max-h-[min(30rem,var(--radix-popover-content-available-height))]');
        expect(list).not.toHaveClass('max-h-[min(28rem,var(--radix-popover-content-available-height))]');
    });
});
