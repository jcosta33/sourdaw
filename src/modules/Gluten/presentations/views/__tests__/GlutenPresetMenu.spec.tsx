import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { DEFAULT_PATCH } from '../../../models/GlutenPatch';
import { glutenStore } from '../../../stores/glutenStore';
import { GLUTEN_PRESETS } from '../../../useCases/glutenPresets';
import { selectGlutenFactoryPreset } from '../../../useCases/selectGlutenFactoryPreset';
import { GlutenCurveColumn } from '../GlutenCurveColumn';
import { GlutenPanel } from '../GlutenPanel';
import { GlutenPresetMenu } from '../GlutenPresetMenu';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');
vi.mock('../../../useCases/selectGlutenFactoryPreset', () => ({ selectGlutenFactoryPreset: vi.fn() }));

const Tooltips = ({ children }: { children: ReactNode }): ReactElement => (
    <TooltipProvider delayDuration={0}>{children}</TooltipProvider>
);

function openList(): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
    return screen.getByRole('dialog', { name: 'Gluten presets' });
}

function renderOpenList(presetName = 'Bus Glue'): HTMLElement {
    render(<GlutenPresetMenu deviceId="gluten-list-device" presetName={presetName} />, { wrapper: Tooltips });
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

const factoryPresets = (list: HTMLElement): HTMLElement => within(list).getByRole('group', { name: 'Factory presets' });

const rowNames = (container: HTMLElement): (string | null)[] =>
    within(container)
        .getAllByRole('button')
        .map((button) => button.textContent);

function focusRow(presetRow: HTMLElement): void {
    act(() => presetRow.focus());
}

const nextFrame = (): Promise<void> =>
    act(
        () =>
            new Promise<void>((resolve) => {
                requestAnimationFrame(() => resolve());
            })
    );

function scrollerOf(presetRow: HTMLElement): HTMLElement {
    const scroller = presetRow.closest<HTMLElement>('[data-preset-list]');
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

const SETTINGS_BY_PRESET: [string, string][] = [
    ['Bus Glue', 'VCA · 4.0:1 · −18.0 dB'],
    ['Gentle Glue', 'VCA · 2.0:1 · −12.0 dB'],
    ['Tight Bus', 'VCA · 4.0:1 · −20.0 dB'],
    ['Opto Vocal', 'Opto · Auto · −25.0 dB'],
    ['Opto Leveler', 'Opto · Auto · −20.0 dB'],
    ['Opto Limiter', 'Opto · Auto · −15.0 dB'],
    ['FET Snare Crush', 'FET · 8.0:1 · −24.0 dB'],
    ['FET Vocal Bite', 'FET · 4.0:1 · −20.0 dB'],
    ['All Buttons In', 'FET · 4.0:1 · −30.0 dB'],
    ['Parallel Smash', 'FET · ∞:1 · −30.0 dB'],
    ['Diode Master', 'Diode · 2.0:1 · −16.0 dB'],
    ['Warm Diode Glue', 'Diode · 3.0:1 · −18.0 dB'],
    ['Transparent Master', 'VCA · 2.0:1 · −10.0 dB'],
    ['Loud Master', 'VCA · 4.0:1 · −15.0 dB'],
    ['EDM Pump', 'VCA · 4.0:1 · −15.0 dB'],
    ['New York Compression', 'FET · 12.0:1 · −28.0 dB'],
];

const GROUPED_ROWS: [string, string[]][] = [
    ['bus', ['Bus Glue', 'Gentle Glue', 'Tight Bus', 'Opto Leveler', 'Warm Diode Glue']],
    ['vocal', ['Opto Vocal', 'FET Vocal Bite']],
    ['mastering', ['Opto Limiter', 'Diode Master', 'Transparent Master', 'Loud Master']],
    ['drums', ['FET Snare Crush', 'Parallel Smash', 'New York Compression']],
    ['creative', ['All Buttons In', 'EDM Pump']],
];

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

    it('prints a row as its name alone', () => {
        const list = renderOpenList();

        expect(within(factoryPresets(list)).getByRole('button', { name: 'Bus Glue' }).textContent).toBe('Bus Glue');
    });

    it('covers every factory preset in the settings table', () => {
        expect(SETTINGS_BY_PRESET.map(([name]) => name)).toEqual(GLUTEN_PRESETS.map((preset) => preset.name));
    });

    it.each(SETTINGS_BY_PRESET)('names %s by its name and describes it by its settings', (name, settings) => {
        const list = renderOpenList();

        const presetRow = within(list).getByRole('button', { name });

        expect(presetRow).toHaveAccessibleName(name);
        expect(presetRow).toHaveAccessibleDescription(settings);
    });

    it.each(GLUTEN_PRESETS.map((preset) => [preset.name, preset] as const))(
        'prints the ratio of %s as its knob reads it once loaded',
        (name, preset) => {
            const list = renderOpenList();
            search(list, name);
            const descriptionId = row(list, new RegExp(name)).getAttribute('aria-describedby') ?? '';
            const settings = document.getElementById(descriptionId)?.textContent ?? '';

            render(<GlutenCurveColumn deviceId="gluten-list-device" patch={preset.patch} />, { wrapper: Tooltips });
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

    it('prints a name in the secondary tone', () => {
        const list = renderOpenList();
        const name = row(list, /Gentle Glue/).firstElementChild;

        expect(name).toHaveClass('text-text-secondary');
        expect(name).not.toHaveClass('text-choice');
    });

    it('packs the category keys at their own widths, so their text starts where a preset name does', () => {
        const list = renderOpenList();
        const categories = within(list).getByRole('group', { name: 'Preset categories' });

        expect(categories).toHaveClass('*:px-2');
        expect(categories).not.toHaveClass('*:flex-auto');
    });

    it('starts the key, heading and name text at one inset, with the keys at the shared key size', () => {
        const list = renderOpenList();

        expect(category(list, 'All')).toHaveClass('text-xs');
        expect(category(list, 'All').firstElementChild).not.toHaveClass('text-caption');
        expect(within(factoryPresets(list)).getByText('bus')).toHaveClass('px-2', 'text-caption', 'capitalize');
        expect(row(list, /Bus Glue/)).toHaveClass('px-2');
    });

    it('fills the current row flat under a bright name', () => {
        const list = renderOpenList('Gentle Glue');
        const current = row(list, /Gentle Glue/);
        const name = current.firstElementChild;

        expect(current).toHaveClass('bg-choice-fill', 'focus-visible:outline-1');
        expect(current).not.toHaveClass('daw-recess');
        expect(current).not.toHaveClass('hover:bg-choice-fill-hover');
        expect(row(list, /Bus Glue/)).not.toHaveClass('bg-choice-fill');
        expect(name).toHaveClass('text-choice');
        expect(name).not.toHaveClass('text-text-secondary');
    });

    it('gives the rows one column and keeps room for the scrollbar', () => {
        const list = renderOpenList();
        const presets = factoryPresets(list);

        expect(presets).toHaveClass('relative', 'overflow-y-auto', '[scrollbar-gutter:stable]');
        expect(presets.firstElementChild).toHaveClass('w-[min(100%,100cqi)]');
    });

    it('is 21.5rem wide, which holds the six category keys on one line', () => {
        const list = renderOpenList();

        expect(list).toHaveClass('w-[21.5rem]');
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

    it('cuts a long name off without a second tooltip from the browser', () => {
        const list = renderOpenList();
        const name = row(list, /Gentle Glue/).firstElementChild;

        expect(name).toHaveClass('truncate', 'min-w-0');
        expect(name).not.toHaveAttribute('title');
    });

    it('groups All by category in the order of the keys, and by preset order inside', () => {
        const list = renderOpenList();

        const groups = within(factoryPresets(list)).getAllByRole('group');

        expect(groups).toHaveLength(GROUPED_ROWS.length);
        GROUPED_ROWS.forEach(([name, names], index) => {
            const group = groups[index]!;
            expect(group).toHaveAccessibleName(name);
            expect(rowNames(group)).toEqual(names);
            expect(group).not.toHaveClass('relative', 'absolute', 'sticky');
        });
        // Tab follows the document, so this is also the order the keyboard takes.
        expect(rowNames(factoryPresets(list))).toEqual(GROUPED_ROWS.flatMap(([, names]) => names));
    });

    it('gives a heading more room above than below, and makes it no key', () => {
        const list = renderOpenList();
        const heading = within(factoryPresets(list)).getByText('bus');

        expect(heading).toHaveClass('pt-2', 'pb-0.5', 'text-text-tertiary');
        expect(heading.tagName).toBe('SPAN');
    });

    // A heading brings its own space, so the first one takes none on top of the gap under the category keys.
    it('takes the space above the first heading back, and only there', () => {
        const list = renderOpenList();
        const firstGroup = within(factoryPresets(list)).getAllByRole('group')[0];

        expect(firstGroup).toHaveClass('group/preset-group');
        expect(within(factoryPresets(list)).getByText('bus')).toHaveClass('group-first/preset-group:pt-0');
        expect(factoryPresets(list)).toHaveClass('-mt-0.5');

        fireEvent.click(category(list, 'vocal'));

        expect(factoryPresets(list)).not.toHaveClass('-mt-0.5');
    });

    it('drops the heading of a group the search leaves empty', () => {
        const list = renderOpenList();

        search(list, 'opto');

        const groups = within(factoryPresets(list)).getAllByRole('group');
        expect(groups.map((group) => group.firstElementChild?.textContent)).toEqual(['bus', 'vocal', 'mastering']);
        expect(rowNames(factoryPresets(list))).toEqual(['Opto Leveler', 'Opto Vocal', 'Opto Limiter']);
    });

    it('shows no heading in a single category', () => {
        const list = renderOpenList();

        fireEvent.click(category(list, 'vocal'));

        expect(within(factoryPresets(list)).queryAllByRole('group')).toEqual([]);
        expect(within(factoryPresets(list)).queryByText('vocal')).not.toBeInTheDocument();
        expect(rowNames(factoryPresets(list))).toEqual(['Opto Vocal', 'FET Vocal Bite']);
    });

    it('shows a row settings in a tooltip on its right while the pointer is over it', async () => {
        const list = renderOpenList();
        const presetRow = row(list, /Tight Bus/);
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        fireEvent.pointerMove(presetRow);

        expect(await screen.findByRole('tooltip')).toHaveTextContent('VCA · 4.0:1 · −20.0 dB');
        expect(document.querySelector('[data-slot="tooltip-content"]')).toHaveAttribute('data-side', 'right');
        expect(presetRow).toHaveAccessibleDescription('VCA · 4.0:1 · −20.0 dB');
    });

    it('shows a row settings in a tooltip on keyboard focus, and keeps one description', async () => {
        const list = renderOpenList();
        const presetRow = row(list, /Tight Bus/);

        focusRow(presetRow);

        expect(await screen.findByRole('tooltip')).toHaveTextContent('VCA · 4.0:1 · −20.0 dB');
        expect(presetRow).toHaveAccessibleName('Tight Bus');
        expect(presetRow).toHaveAccessibleDescription('VCA · 4.0:1 · −20.0 dB');
    });

    it('keeps the tooltip through the scroll that brings a focused row into view, and not through a later one', async () => {
        const list = renderOpenList();
        const presetRow = row(list, /Tight Bus/);

        focusRow(presetRow);
        fireEvent.scroll(factoryPresets(list));

        expect(screen.getByRole('tooltip')).toBeInTheDocument();
        await nextFrame();
        fireEvent.scroll(factoryPresets(list));
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    // This environment does not tell a keyboard's focus from a pointer's, so each case answers `:focus-visible`
    // for its row. The focus trap asks for no scroll when it wraps round, which is what the cases ask for too.
    async function focusLaidOutRow(visible: boolean, top: number, scrolledTo: number): Promise<HTMLElement> {
        const list = renderOpenList();
        // The reveal of the current preset on opening is over before the layout stands in.
        await nextFrame();
        const presetRow = row(list, /Tight Bus/);
        const scroller = scrollerOf(presetRow);
        layOutRow(scroller, presetRow, top);
        scroller.scrollTop = scrolledTo;
        const matches = presetRow.matches.bind(presetRow);
        vi.spyOn(presetRow, 'matches').mockImplementation((selectors: string) =>
            selectors === ':focus-visible' ? visible : matches(selectors)
        );

        act(() => presetRow.focus({ preventScroll: true }));

        return scroller;
    }

    it.each([
        ['below', 200, 0, 124],
        ['above', 40, 200, 40],
    ])(
        'scrolls to a row %s the visible part when the keyboard reaches it, and keeps its tooltip',
        async (_side, top, scrolledTo, expected) => {
            const scroller = await focusLaidOutRow(true, top, scrolledTo);

            expect(scroller.scrollTop).toBe(expected);
            fireEvent.scroll(scroller);
            expect(screen.getByRole('tooltip')).toHaveTextContent('VCA · 4.0:1 · −20.0 dB');
        }
    );

    it('leaves the list where it is when the keyboard reaches a row already in view', async () => {
        const scroller = await focusLaidOutRow(true, 40, 10);

        expect(scroller.scrollTop).toBe(10);
    });

    it('leaves the list where it is when a pointer press focuses a row out of view', async () => {
        const scroller = await focusLaidOutRow(false, 200, 0);

        expect(scroller.scrollTop).toBe(0);
    });

    it('closes the list on one Escape from a row showing its tooltip, and returns to the Presets key', async () => {
        const list = renderOpenList();
        const presetRow = row(list, /Tight Bus/);
        focusRow(presetRow);
        expect(await screen.findByRole('tooltip')).toBeInTheDocument();

        fireEvent.keyDown(presetRow, { key: 'Escape', code: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gluten presets' })).toBeNull());
        await waitFor(() => expect(screen.getByRole('button', { name: 'Presets' })).toHaveFocus());
    });

    it('lets a search with text take Escape while a row tooltip shows under the pointer', async () => {
        const list = renderOpenList();
        search(list, 'opto');
        const field = within(list).getByRole('searchbox', { name: 'Search Gluten presets' });
        act(() => field.focus());
        fireEvent.pointerMove(row(list, /Opto Vocal/));
        expect(await screen.findByRole('tooltip')).toBeInTheDocument();

        fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });

        expect(screen.getByRole('dialog', { name: 'Gluten presets' })).toBeVisible();
        expect(field).toHaveValue('');
    });

    it('keeps the list through a held Escape repeating while a row tooltip shows', async () => {
        const list = renderOpenList();
        const presetRow = row(list, /Tight Bus/);
        focusRow(presetRow);
        expect(await screen.findByRole('tooltip')).toBeInTheDocument();

        fireEvent.keyDown(presetRow, { key: 'Escape', code: 'Escape', repeat: true });

        expect(screen.getByRole('dialog', { name: 'Gluten presets' })).toBeVisible();
    });

    it('does not scroll back to the current preset when its tooltip opens', async () => {
        const list = renderOpenList('Gentle Glue');
        const current = row(list, /Gentle Glue/);
        const scroller = scrollerOf(current);
        layOutRow(scroller, current, 200);
        await waitFor(() => expect(scroller.scrollTop).toBe(124));
        scroller.scrollTop = 0;

        fireEvent.pointerMove(current);
        expect(await screen.findByRole('tooltip')).toBeInTheDocument();
        await nextFrame();

        expect(scroller.scrollTop).toBe(0);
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
        const { rerender } = render(<GlutenPresetMenu deviceId="gluten-list-device" presetName="Bus Glue" />, {
            wrapper: Tooltips,
        });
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

    it('steps Next through every preset in the order All lists them, and back to the first', async () => {
        const deviceId = 'gluten-walk-device';
        const putOn = (name: string): void => {
            glutenStore.set({ [deviceId]: { patch: { ...DEFAULT_PATCH, name }, uiLevel: 1 } });
        };
        vi.mocked(selectGlutenFactoryPreset).mockImplementation((_deviceId, presetId) => {
            putOn(GLUTEN_PRESETS.find((preset) => preset.id === presetId)!.name);
            return Promise.resolve();
        });
        putOn('Bus Glue');
        render(<GlutenPanel deviceId={deviceId} />, { wrapper: Tooltips });
        const listed = rowNames(factoryPresets(openList()));
        const loaded = (): string => glutenStore.value?.[deviceId]?.patch.name ?? '';
        const walked = [loaded()];

        for (let step = 0; step < listed.length; step += 1) {
            const from = loaded();
            fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
            await waitFor(() => expect(loaded()).not.toBe(from));
            walked.push(loaded());
        }

        expect(listed).toHaveLength(GLUTEN_PRESETS.length);
        expect(walked).toEqual([...listed, listed[0]]);
    });

    it('may grow to 30rem, within the room on screen', () => {
        const list = renderOpenList();

        expect(list).toHaveClass('max-h-[min(30rem,var(--radix-popover-content-available-height))]');
        expect(list).not.toHaveClass('max-h-[min(28rem,var(--radix-popover-content-available-height))]');
    });
});
