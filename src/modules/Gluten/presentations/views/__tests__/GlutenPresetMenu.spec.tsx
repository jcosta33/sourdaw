import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { GLUTEN_PRESETS } from '../../../useCases/glutenPresets';
import { GlutenCurveColumn } from '../GlutenCurveColumn';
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

function scrollerOf(presetRow: HTMLElement): HTMLElement {
    const scroller = presetRow.parentElement;
    if (!scroller) {
        throw new Error('a preset row must sit in the list');
    }
    return scroller;
}

/** Stands in for layout this environment does not compute: a 100px list and a 24px row at `top` in it. */
function layOutRow(scroller: HTMLElement, presetRow: HTMLElement, top: number): void {
    Object.defineProperty(scroller, 'clientHeight', { value: 100 });
    Object.defineProperty(presetRow, 'offsetTop', { value: top });
    Object.defineProperty(presetRow, 'offsetHeight', { value: 24 });
}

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

    it.each(GLUTEN_PRESETS.map((preset) => [preset.name, preset] as const))(
        'prints the ratio of %s as its knob reads it once loaded',
        (name, preset) => {
            const list = renderOpenList();
            search(list, name);
            const settings = row(list, new RegExp(name)).children[1]?.textContent ?? '';

            render(<GlutenCurveColumn deviceId="gluten-list-device" patch={preset.patch} />);
            const knob = screen.getByRole('slider', { name: 'Ratio', hidden: true });

            expect(settings.split(' · ')[1]).toBe(knob.getAttribute('aria-valuetext'));
        }
    );

    it('marks only the current preset and scrolls the list down to it when it opens', async () => {
        const list = renderOpenList('Gentle Glue');
        const current = row(list, /Gentle Glue/);
        const scroller = scrollerOf(current);
        layOutRow(scroller, current, 200);

        expect(within(list).getAllByRole('button', { pressed: true })).toEqual([category(list, 'All'), current]);
        await waitFor(() => expect(scroller.scrollTop).toBe(124));
    });

    it('prints a name in the secondary tone and its settings and category in the tertiary one', () => {
        const list = renderOpenList();
        const [name, settings, kind] = Array.from(row(list, /Gentle Glue/).children);

        expect(name).toHaveClass('text-text-secondary');
        expect(name).not.toHaveClass('text-choice');
        expect(settings).toHaveClass('text-text-tertiary');
        expect(kind).toHaveClass('text-text-tertiary');
    });

    it('packs the category keys at their own widths, so their text starts where a preset name does', () => {
        const list = renderOpenList();
        const categories = within(list).getByRole('group', { name: 'Preset categories' });

        expect(categories).toHaveClass('*:px-2');
        expect(categories).not.toHaveClass('*:flex-auto');
    });

    it('fills the current row flat under a bright name', () => {
        const list = renderOpenList('Gentle Glue');
        const current = row(list, /Gentle Glue/);
        const [name, settings, kind] = Array.from(current.children);

        expect(current).toHaveClass('bg-choice-fill', 'focus-visible:outline-1');
        expect(current).not.toHaveClass('daw-recess');
        expect(current).not.toHaveClass('hover:bg-choice-fill-hover');
        expect(row(list, /Bus Glue/)).not.toHaveClass('bg-choice-fill');
        expect(name).toHaveClass('text-choice');
        expect(name).not.toHaveClass('text-text-secondary');
        expect(settings).toHaveClass('text-text-tertiary');
        expect(kind).toHaveClass('text-text-tertiary');
    });

    it('gives settings and category fixed columns and keeps room for the scrollbar', () => {
        const list = renderOpenList();
        const presets = within(list).getByRole('group', { name: 'Factory presets' });

        expect(presets).toHaveClass(
            'grid-cols-[minmax(0,calc(min(100%,100cqi)-8.5rem-4.5rem-1.5rem))_8.5rem_4.5rem]',
            '[scrollbar-gutter:stable]'
        );
    });

    it('takes the list to the popover edge and measures the row tracks against the popover', () => {
        const list = renderOpenList();

        expect(list).toHaveClass('@container', 'p-2');
        expect(within(list).getByRole('group', { name: 'Factory presets' })).toHaveClass('-mr-2');
    });

    // The rows stop short of a scrollbar that takes space, so the search row reserves the same space.
    it('ends the search row where the rows end, with room left for the focus outline', () => {
        const list = renderOpenList();
        const searchRow = within(list).getByRole('searchbox').parentElement?.parentElement;

        expect(searchRow).toHaveClass('w-[min(100%,100cqi)]');
        expect(searchRow?.parentElement).toHaveClass(
            '-mr-2',
            'shrink-0',
            'overflow-hidden',
            '[scrollbar-gutter:stable]',
            '-my-px',
            'py-px',
            '-ml-px',
            'pl-px'
        );
    });

    it('fills a row that is not chosen by half and brightens its name while the pointer is over it', () => {
        const list = renderOpenList('Gentle Glue');
        const idle = row(list, /Bus Glue/);
        const chosen = row(list, /Gentle Glue/);

        expect(idle).toHaveClass('group/preset-row', 'hover:bg-choice-fill-hover');
        expect(idle).not.toHaveClass('hover:bg-surface-raised/60');
        expect(idle.firstElementChild).toHaveClass('group-hover/preset-row:text-choice');
        expect(chosen.firstElementChild).not.toHaveClass('group-hover/preset-row:text-choice');
    });

    it('gives a name its full text to show where it is cut off', () => {
        const list = renderOpenList();

        expect(row(list, /Gentle Glue/).firstElementChild).toHaveAttribute('title', 'Gentle Glue');
    });

    it('keeps the count the same width, right-aligned in tabular figures, as it changes', () => {
        const list = renderOpenList();
        const count = within(list).getByText('16 presets');

        search(list, 'Bus Glue');

        expect(within(list).getByText('1 preset')).toBe(count);
        expect(count).toHaveClass('w-[4.5rem]', 'shrink-0', 'text-right', 'tabular-nums');
    });

    it('scrolls back up to a current preset above the visible part', async () => {
        const list = renderOpenList('Gentle Glue');
        const current = row(list, /Gentle Glue/);
        const scroller = scrollerOf(current);
        layOutRow(scroller, current, 40);
        scroller.scrollTop = 200;

        await waitFor(() => expect(scroller.scrollTop).toBe(40));
    });

    it('reveals the preset that becomes current while the list is open', async () => {
        const { rerender } = render(<GlutenPresetMenu deviceId="gluten-list-device" presetName="Bus Glue" />);
        const list = openList();
        const next = row(list, /Gentle Glue/);
        const scroller = scrollerOf(next);
        layOutRow(scroller, next, 200);

        rerender(<GlutenPresetMenu deviceId="gluten-list-device" presetName="Gentle Glue" />);

        await waitFor(() => expect(scroller.scrollTop).toBe(124));
    });

    it('closes on Escape from a category key and keeps the search text', async () => {
        const list = renderOpenList();
        search(list, 'opto');
        const vocal = category(list, 'vocal');
        vocal.focus();

        fireEvent.keyDown(vocal, { key: 'Escape', code: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gluten presets' })).toBeNull());
        const reopened = openList();
        expect(within(reopened).getByRole('searchbox', { name: 'Search Gluten presets' })).toHaveValue('opto');
    });

    it('may grow to 30rem, within the room on screen', () => {
        const list = renderOpenList();

        expect(list).toHaveClass('max-h-[min(30rem,var(--radix-popover-content-available-height))]');
        expect(list).not.toHaveClass('max-h-[min(28rem,var(--radix-popover-content-available-height))]');
    });
});
