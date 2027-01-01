import { type ReactElement, type ReactNode } from 'react';

import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { isDeviceEditorControlTarget } from '#/utils/UI/isDeviceEditorControlTarget';

import { DevicePresetMenu } from '../DevicePresetMenu';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

const GROUPS = [
    {
        category: 'Warm',
        presets: [
            { id: 'tape', name: 'Tape' },
            { id: 'tube', name: 'Tube' },
        ],
    },
    { category: 'Harsh', presets: [{ id: 'fold', name: 'Fold' }] },
    { category: 'Told', presets: [{ id: 'story', name: 'Story', description: 'A described row' }] },
];

const Tooltips = ({ children }: { children: ReactNode }): ReactElement => (
    <TooltipProvider delayDuration={0}>{children}</TooltipProvider>
);

function renderOpenList(currentName = 'Tape', onChoose: (id: string) => void = () => {}, groups = GROUPS): HTMLElement {
    render(<DevicePresetMenu deviceName="Sample" groups={groups} currentName={currentName} onChoose={onChoose} />, {
        wrapper: Tooltips,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
    return screen.getByRole('dialog', { name: 'Sample presets' });
}

const factoryPresets = (list: HTMLElement): HTMLElement => within(list).getByRole('group', { name: 'Factory presets' });

const row = (list: HTMLElement, name: string): HTMLElement => within(list).getByRole('button', { name });

const rowNames = (list: HTMLElement): (string | null)[] =>
    within(factoryPresets(list))
        .getAllByRole('button')
        .map((button) => button.textContent);

function search(list: HTMLElement, term: string): void {
    fireEvent.change(within(list).getByRole('searchbox', { name: 'Search Sample presets' }), {
        target: { value: term },
    });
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

/** Stands in for layout this environment does not compute: a 24px row at `top`. */
function layOutRow(presetRow: HTMLElement, top: number): void {
    Object.defineProperty(presetRow, 'offsetTop', { value: top });
    Object.defineProperty(presetRow, 'offsetHeight', { value: 24 });
}

describe('DevicePresetMenu', () => {
    it('gives a row without a description neither a tooltip nor a description', async () => {
        const list = renderOpenList();
        const plain = row(list, 'Tube');

        fireEvent.pointerMove(plain);
        act(() => plain.focus());
        await nextFrame();

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(plain).not.toHaveAttribute('aria-describedby');

        fireEvent.pointerMove(row(list, 'Story'));

        expect(await screen.findByRole('tooltip')).toHaveTextContent('A described row');
    });

    it('closes on one Escape from a row without a description and returns to the Presets key', async () => {
        const list = renderOpenList();
        const plain = row(list, 'Tube');
        act(() => plain.focus());

        fireEvent.keyDown(plain, { key: 'Escape', code: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Sample presets' })).toBeNull());
        await waitFor(() => expect(screen.getByRole('button', { name: 'Presets' })).toHaveFocus());
    });

    it('keeps the list and the search text when Escape cancels an input-method composition', () => {
        const list = renderOpenList();
        const field = within(list).getByRole('searchbox', { name: 'Search Sample presets' });
        search(list, 'Tube');

        fireEvent.keyDown(field, { key: 'Escape', code: 'Escape', isComposing: true });

        expect(screen.getByRole('dialog', { name: 'Sample presets' })).toBeVisible();
        expect(field).toHaveValue('Tube');

        fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });

        expect(screen.getByRole('dialog', { name: 'Sample presets' })).toBeVisible();
        expect(field).toHaveValue('');
    });

    it('claims the Escape that closes it, so the window behind stays open', () => {
        const list = renderOpenList();
        const plain = row(list, 'Tube');
        const escape = createEvent.keyDown(plain, { key: 'Escape', code: 'Escape' });

        fireEvent(plain, escape);

        expect(escape.defaultPrevented).toBe(true);
    });

    it('draws no category keys for one group, so the first row is next after the search field', () => {
        const list = renderOpenList('Tape', () => {}, GROUPS.slice(0, 1));
        const field = within(list).getByRole('searchbox', { name: 'Search Sample presets' });
        const focusable = list.querySelectorAll('input, button, [tabindex]:not([tabindex="-1"])');

        expect(within(list).queryByRole('group', { name: 'Preset categories' })).not.toBeInTheDocument();
        expect(rowNames(list)).toEqual(['Tape', 'Tube']);
        expect(Array.from(focusable)).toEqual([field, row(list, 'Tape'), row(list, 'Tube')]);
    });

    it('searches by category as well as by name, and counts what is left', () => {
        const list = renderOpenList();

        search(list, 'harsh');

        expect(rowNames(list)).toEqual(['Fold']);
        expect(within(list).getByText('1 preset')).toBeVisible();

        search(list, 'tu');

        expect(rowNames(list)).toEqual(['Tube']);
    });

    it('calls what it offers presets when the caller passes no words', () => {
        const list = renderOpenList();
        const field = within(list).getByRole('searchbox', { name: 'Search Sample presets' });

        expect(field).toHaveAttribute('placeholder', 'Search presets');
        expect(within(list).getByRole('group', { name: 'Preset categories' })).toBeVisible();
        expect(within(list).getByText('4 presets')).toBeVisible();

        search(list, 'no such row');

        expect(within(list).getByRole('status')).toHaveTextContent('No presets match your search.');
        expect(within(list).getByText('0 presets')).toBeVisible();
    });

    it('says the caller’s words on the key, the search, the count and the list', () => {
        const words = {
            openKey: 'Voices',
            searchPlaceholder: 'Find a voice',
            searchLabel: 'Search Sample voices',
            one: 'voice',
            many: 'voices',
            empty: 'No voices match.',
            popoverLabel: 'Sample voices',
            categoriesLabel: 'Voice families',
            rowsLabel: 'Voices',
        };
        render(
            <DevicePresetMenu
                deviceName="Sample"
                groups={GROUPS}
                currentName="Tape"
                onChoose={() => {}}
                words={words}
            />,
            { wrapper: Tooltips }
        );

        fireEvent.click(screen.getByRole('button', { name: 'Voices' }));
        const list = screen.getByRole('dialog', { name: 'Sample voices' });
        const field = within(list).getByRole('searchbox', { name: 'Search Sample voices' });

        expect(field).toHaveAttribute('placeholder', 'Find a voice');
        expect(within(list).getByRole('group', { name: 'Voice families' })).toBeVisible();
        expect(within(list).getByRole('group', { name: 'Voices' })).toBeVisible();
        expect(within(list).getByText('4 voices')).toBeVisible();

        fireEvent.change(field, { target: { value: 'fold' } });
        expect(within(list).getByText('1 voice')).toBeVisible();

        fireEvent.change(field, { target: { value: 'no such row' } });
        expect(within(list).getByRole('status')).toHaveTextContent('No voices match.');
    });

    it("holds the count at the width the caller's words ask for", () => {
        const words = {
            openKey: 'Voices',
            searchPlaceholder: 'Find a voice',
            searchLabel: 'Search Sample voices',
            one: 'voice',
            many: 'voices',
            empty: 'No voices match.',
            popoverLabel: 'Sample voices',
            categoriesLabel: 'Voice families',
            rowsLabel: 'Voices',
            countWidth: 'w-24',
        };
        render(
            <DevicePresetMenu
                deviceName="Sample"
                groups={GROUPS}
                currentName="Tape"
                onChoose={() => {}}
                words={words}
            />,
            { wrapper: Tooltips }
        );

        fireEvent.click(screen.getByRole('button', { name: 'Voices' }));
        const list = screen.getByRole('dialog', { name: 'Sample voices' });
        const count = within(list).getByText('4 voices');

        expect(count).toHaveClass('w-24');
        expect(count).not.toHaveClass('w-[4.5rem]');
    });

    it('reports the chosen row by its id and stays open', () => {
        const onChoose = vi.fn();
        const list = renderOpenList('Tape', onChoose);

        fireEvent.click(row(list, 'Fold'));

        expect(onChoose.mock.calls).toEqual([['fold']]);
        expect(screen.getByRole('dialog', { name: 'Sample presets' })).toBeVisible();
    });

    it('scrolls to a row without a description when the keyboard reaches it', async () => {
        const list = renderOpenList();
        await nextFrame();
        const plain = row(list, 'Fold');
        const scroller = scrollerOf(plain);
        Object.defineProperty(scroller, 'clientHeight', { value: 100 });
        layOutRow(plain, 200);
        const matches = plain.matches.bind(plain);
        vi.spyOn(plain, 'matches').mockImplementation((selectors: string) => {
            if (selectors === ':focus-visible') {
                return true;
            }
            return matches(selectors);
        });

        act(() => plain.focus({ preventScroll: true }));

        expect(scroller.scrollTop).toBe(124);
    });

    it('scrolls the current row without a description into view when the list opens', async () => {
        const list = renderOpenList('Fold');
        const current = row(list, 'Fold');
        const scroller = scrollerOf(current);
        Object.defineProperty(scroller, 'clientHeight', { value: 100 });
        layOutRow(current, 200);

        await nextFrame();

        expect(scroller.scrollTop).toBe(124);
    });

    it('marks no row for a name that is not listed and opens at the top', async () => {
        const list = renderOpenList('Custom');
        const rows = within(factoryPresets(list)).getAllByRole('button');
        const scroller = scrollerOf(row(list, 'Tape'));
        Object.defineProperty(scroller, 'clientHeight', { value: 100 });
        for (const presetRow of rows) {
            layOutRow(presetRow, 200);
        }

        await nextFrame();

        expect(rows.map((presetRow) => presetRow.getAttribute('aria-pressed'))).toEqual([
            'false',
            'false',
            'false',
            'false',
        ]);
        expect(scroller.scrollTop).toBe(0);
    });

    it('marks the popover inside a device window without duplicating data-device-editor and admits only non-text controls', () => {
        render(
            <div role="dialog" data-device-editor="" aria-modal="false">
                <DevicePresetMenu deviceName="Sample" groups={GROUPS} currentName="Tape" onChoose={() => {}} />
            </div>,
            { wrapper: Tooltips }
        );
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));

        const list = screen.getByRole('dialog', { name: 'Sample presets' });
        const searchbox = within(list).getByRole('searchbox', { name: 'Search Sample presets' });
        const categoryKey = within(list).getByRole('button', { name: 'Harsh' });
        const plainRow = row(list, 'Tube');
        const describedRow = row(list, 'Story');

        expect(list).toHaveAttribute('data-device-editor-popover', '');
        expect(list).not.toHaveAttribute('data-device-editor');
        expect(document.querySelectorAll('[data-device-editor]')).toHaveLength(1);
        expect(isDeviceEditorControlTarget(plainRow)).toBe(true);
        expect(isDeviceEditorControlTarget(describedRow)).toBe(true);
        expect(isDeviceEditorControlTarget(categoryKey)).toBe(true);
        expect(searchbox).toHaveValue('');
        expect(isDeviceEditorControlTarget(searchbox)).toBe(false);
    });

    it('leaves the popover unmarked and rejects its rows when opened outside a device window', () => {
        const list = renderOpenList();

        expect(list).not.toHaveAttribute('data-device-editor-popover');
        expect(isDeviceEditorControlTarget(row(list, 'Tube'))).toBe(false);
    });

    it('keeps the popover open and focus on the clicked row when currentName reverts', () => {
        const { rerender } = render(
            <DevicePresetMenu deviceName="Sample" groups={GROUPS} currentName="Tape" onChoose={() => {}} />,
            { wrapper: Tooltips }
        );
        fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
        const list = screen.getByRole('dialog', { name: 'Sample presets' });
        const foldRow = row(list, 'Fold');

        act(() => foldRow.focus());
        fireEvent.click(foldRow);
        rerender(<DevicePresetMenu deviceName="Sample" groups={GROUPS} currentName="Fold" onChoose={() => {}} />);
        expect(foldRow).toHaveAttribute('aria-pressed', 'true');
        expect(foldRow).toHaveFocus();

        rerender(<DevicePresetMenu deviceName="Sample" groups={GROUPS} currentName="Tape" onChoose={() => {}} />);

        expect(screen.getByRole('dialog', { name: 'Sample presets' })).toBeVisible();
        expect(foldRow).toHaveFocus();
        expect(row(list, 'Tape')).toHaveAttribute('aria-pressed', 'true');
        expect(foldRow).toHaveAttribute('aria-pressed', 'false');
    });
});
