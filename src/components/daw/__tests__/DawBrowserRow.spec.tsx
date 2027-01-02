import { type ComponentProps } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { ChevronRight, Music2 } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DawBrowserLinkRow, DawBrowserRow } from '../DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '../rowState';

// The shared setup stubs the tooltip out; these cases observe the real one.
vi.unmock('#/components/ui/tooltip');

type RowOverrides = Partial<ComponentProps<typeof DawBrowserRow>>;

const renderRow = (overrides: RowOverrides = {}) => {
    const view = render(
        <TooltipProvider delayDuration={0}>
            <div data-testid="scroller">
                <DawBrowserRow
                    icon={Music2}
                    label="Test Row"
                    description="Test Description"
                    count={5}
                    onClick={vi.fn()}
                    {...overrides}
                />
            </div>
        </TooltipProvider>
    );
    return { ...view, row: screen.getByRole('button'), scroller: screen.getByTestId('scroller') };
};

// This environment does not work out `:focus-visible`, so each test says how the focus arrived.
const focusRow = (row: HTMLElement, arrivedByKeyboard: boolean): void => {
    const matches = row.matches.bind(row);
    vi.spyOn(row, 'matches').mockImplementation((selectors: string) => {
        if (selectors === ':focus-visible') {
            return arrivedByKeyboard;
        }
        return matches(selectors);
    });
    act(() => row.focus());
};

const nextFrame = (): Promise<void> =>
    act(
        () =>
            new Promise<void>((resolve) => {
                requestAnimationFrame(() => resolve());
            })
    );

const CLOSING_ACTIONS = [
    ['a blur', (row: HTMLElement) => act(() => row.blur())],
    ['a pointer press', (row: HTMLElement) => fireEvent.pointerDown(row, { pointerType: 'mouse' })],
    ['a click', (row: HTMLElement) => fireEvent.click(row)],
    ['Escape', (row: HTMLElement) => fireEvent.keyDown(row, { key: 'Escape', code: 'Escape' })],
] as const;

describe('DawBrowserRow', () => {
    it('puts the name and the count on one 32px line and draws no description under them', () => {
        const { row } = renderRow();

        expect(row).toHaveClass('h-8', 'flex', 'items-center');
        expect(screen.getByText('Test Row').parentElement).toBe(row);
        expect(screen.getByText('5').parentElement).toBe(row);
        expect(screen.getByText('Test Description')).not.toBeVisible();
    });

    it('has no native title and draws no chevron', () => {
        const { row, container } = renderRow();

        expect(row).not.toHaveAttribute('title');
        expect(container.querySelector('[title]')).toBeNull();
        expect(container.querySelector('.lucide-chevron-right')).toBeNull();
    });

    it('draws the shared keyboard focus ring on its button', () => {
        const { row } = renderRow();

        expect(row.className).toContain(FOCUS_ROW_CLASS_NAME);
    });

    it('keeps a visible edge in forced colours, since the flat row has no border', () => {
        const { row } = renderRow();

        expect(row.className).toContain(FORCED_EDGE_CLASS_NAME);
    });

    it('names the row by its label and count', () => {
        const { row } = renderRow();

        expect(row).toHaveAccessibleName('Test Row 5');
    });

    it('names a row without a count by its label alone', () => {
        const { row } = renderRow({ count: undefined });

        expect(row).toHaveAccessibleName('Test Row');
    });

    it('takes a fuller accessible name over its visible label', () => {
        const { row } = renderRow({ accessibleName: 'Test Row: "Track 1"' });

        expect(row).toHaveAccessibleName('Test Row: "Track 1"');
    });

    it('describes the row by its description', () => {
        const { row } = renderRow();

        expect(row).toHaveAccessibleDescription('Test Description');
    });

    it('carries its route id and opens on a press', () => {
        const onClick = vi.fn();
        const { row } = renderRow({ routeId: 'effects-midifx', onClick });

        fireEvent.click(row);

        expect(row).toHaveAttribute('data-route-id', 'effects-midifx');
        expect(onClick).toHaveBeenCalledOnce();
    });

    it('draws its name in the name tone at rest and in the primary tone under the pointer', () => {
        const { row } = renderRow();
        const name = screen.getByText('Test Row');

        expect(row).toHaveClass('group/browser-row');
        expect(row).not.toHaveClass('text-text-secondary');
        expect(name).toHaveClass('text-text-name', 'group-hover/browser-row:text-text-primary');
        expect(name).not.toHaveClass('text-foreground');
    });

    it('draws a quiet row on the same line, with a quieter name that brightens on hover', () => {
        const { row } = renderRow({ isQuiet: true, count: undefined });

        expect(row).toHaveClass('h-8', 'gap-3', 'pl-3', 'rounded-[4px]');
        expect(row).toHaveClass('text-text-secondary', 'hover:text-foreground');
        expect(screen.getByText('Test Row')).not.toHaveClass('text-text-name');
    });

    it('shows the description as a tooltip under the pointer and still describes the row once', async () => {
        const { row } = renderRow();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        fireEvent.pointerMove(row, { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Test Description');
        expect(row).toHaveAttribute('data-state', 'delayed-open');
        expect(row).toHaveAccessibleDescription('Test Description');
    });

    it('shows the tooltip on keyboard focus without adding it to the description', () => {
        const { row } = renderRow();

        focusRow(row, true);

        const tooltip = screen.getByRole('tooltip');
        expect(tooltip).toHaveTextContent('Test Description');
        expect(tooltip.id).not.toBe('');
        expect(row.getAttribute('aria-describedby')?.split(' ')).not.toContain(tooltip.id);
        expect(row).toHaveAccessibleDescription('Test Description');
    });

    it('shows no tooltip for focus that did not come from the keyboard', () => {
        const { row } = renderRow();

        focusRow(row, false);

        expect(row).toHaveFocus();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    // With no IntersectionObserver here, the tooltip takes any scroll of an ancestor as one that moves the row.
    it('keeps the tooltip through a scroll in the frame the row took focus, and no later one', async () => {
        const { row, scroller } = renderRow();
        focusRow(row, true);

        fireEvent.scroll(scroller);
        expect(screen.getByRole('tooltip')).toHaveTextContent('Test Description');

        await nextFrame();
        fireEvent.scroll(scroller);
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    it.each(CLOSING_ACTIONS)('closes the tooltip on %s, even in the frame the row took focus', (_name, close) => {
        const { row } = renderRow();
        focusRow(row, true);
        expect(screen.getByRole('tooltip')).toBeInTheDocument();

        close(row);

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    it('raises no tooltip where it is turned off, and keeps the description', async () => {
        const { row } = renderRow({ hasTooltip: false });

        fireEvent.pointerMove(row, { pointerType: 'mouse' });
        focusRow(row, true);
        await nextFrame();

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(row).not.toHaveAttribute('title');
        expect(row).toHaveAccessibleDescription('Test Description');
    });

    it('leaves a row with neither drag nor single press as a plain button', () => {
        const { row } = renderRow();

        expect(row).not.toHaveAttribute('draggable');
        expect(row).not.toHaveClass('cursor-grab');
        expect(fireEvent.keyDown(row, { key: 'Enter', repeat: true })).toBe(true);
    });

    it('drags with the handler it is given', () => {
        const onDragStart = vi.fn();
        const { row } = renderRow({ onDragStart });

        fireEvent.dragStart(row);

        expect(row).toHaveAttribute('draggable', 'true');
        expect(row).toHaveClass('cursor-grab', 'active:cursor-grabbing');
        expect(onDragStart).toHaveBeenCalledOnce();
    });

    it('takes one press from a held Enter on a single-press row', () => {
        const { row } = renderRow({ isSinglePress: true });

        // False means the default, which is what presses the button, was prevented.
        expect(fireEvent.keyDown(row, { key: 'Enter' })).toBe(true);
        expect(fireEvent.keyDown(row, { key: 'Enter', repeat: true })).toBe(false);
    });

    it('shows its hover mark at the right edge, hidden until the pointer or keyboard focus is on the row', () => {
        const { row, container } = renderRow({ count: undefined, hoverMark: Music2 });

        const [glyph, mark] = container.querySelectorAll('svg');

        expect(row).toHaveClass('group/browser-row');
        expect(glyph).not.toHaveClass('opacity-0');
        expect(mark).toHaveAttribute('aria-hidden', 'true');
        expect(mark).toHaveClass(
            'opacity-0',
            'group-hover/browser-row:opacity-100',
            'group-focus-visible/browser-row:opacity-100'
        );
        expect(row).toHaveAccessibleName('Test Row');
    });

    it('draws no description, tooltip or description reference for a row that has none', async () => {
        const { row } = renderRow({ description: undefined });

        fireEvent.pointerMove(row, { pointerType: 'mouse' });
        focusRow(row, true);
        await nextFrame();

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(row).not.toHaveAttribute('aria-describedby');
    });

    it('adds a second line under the name only when it has a status', () => {
        const { row } = renderRow({ status: 'Scanning...', count: undefined });

        expect(screen.getByText('Scanning...').parentElement).toBe(row);
        expect(screen.getByText('Scanning...')).toHaveClass('basis-full', 'pl-7');
        expect(row).toHaveClass('flex-wrap');
        expect(row).not.toHaveClass('h-8');
    });

    it('takes a toggle state only where it is given one', () => {
        const { row } = renderRow();

        expect(row).not.toHaveAttribute('aria-pressed');
        expect(row).toHaveClass('hover:bg-[var(--color-browser-row-hover)]');
    });

    it('takes a fold state only where it is given one', () => {
        const plain = renderRow();
        expect(plain.row).not.toHaveAttribute('aria-expanded');
        plain.unmount();

        expect(renderRow({ isExpanded: true }).row).toHaveAttribute('aria-expanded', 'true');
    });

    it('says a closed fold row is closed', () => {
        const { row } = renderRow({ isExpanded: false });

        expect(row).toHaveAttribute('aria-expanded', 'false');
    });

    it('draws a pressed row with the choice fill and label in place of the hover fill', () => {
        const { row } = renderRow({ isPressed: true });

        expect(row).toHaveAttribute('aria-pressed', 'true');
        expect(row).toHaveClass('bg-choice-fill', 'daw-forced-on');
        expect(row).not.toHaveClass('hover:bg-[var(--color-browser-row-hover)]');
        expect(screen.getByText('Test Row')).toHaveClass('text-choice');
    });

    it('mutes the name of a dimmed row', () => {
        renderRow({ isDimmed: true });

        expect(screen.getByText('Test Row')).toHaveClass('text-muted-foreground');
        expect(screen.getByText('Test Row')).not.toHaveClass('text-text-name');
    });

    it('gives a folder glyph its warm colour and every other glyph the quiet one', () => {
        const folder = renderRow({ glyphTone: 'folder' });
        expect(folder.container.querySelector('svg')).toHaveClass('text-[#cbb594]');
        folder.unmount();

        const plain = renderRow();
        expect(plain.container.querySelector('svg')).toHaveClass('text-[var(--color-browser-row-glyph)]');
    });

    it('keeps its end mark showing when no control takes its place', () => {
        const { container } = renderRow({ endMark: ChevronRight });

        const mark = container.querySelector('svg.lucide-chevron-right');

        expect(mark).toHaveAttribute('aria-hidden', 'true');
        expect(mark).not.toHaveClass('[@media(hover:none)]:opacity-0');
        expect(mark).not.toHaveClass('group-hover/browser-row-host:opacity-0');
    });

    it('hands its end mark over to a control under the pointer, on focus, while open and on touch', () => {
        const onClick = vi.fn();
        const onControlClick = vi.fn();
        const { container } = render(
            <DawBrowserRow
                icon={Music2}
                label="Test Row"
                endMark={ChevronRight}
                endMarkControl={
                    <button type="button" onClick={onControlClick}>
                        Options
                    </button>
                }
                onClick={onClick}
            />
        );
        const control = screen.getByRole('button', { name: 'Options' });

        expect(container.querySelector('svg.lucide-chevron-right')).toHaveClass(
            'group-hover/browser-row-host:opacity-0',
            'group-focus-within/browser-row-host:opacity-0',
            'group-has-[[aria-expanded=true]]/browser-row-host:opacity-0',
            '[@media(hover:none)]:opacity-0'
        );
        expect(control.parentElement).toHaveClass(
            'opacity-0',
            'group-hover/browser-row-host:opacity-100',
            'group-focus-within/browser-row-host:opacity-100',
            'has-[[aria-expanded=true]]:opacity-100',
            '[@media(hover:none)]:opacity-100'
        );
        expect(screen.getByRole('button', { name: 'Test Row' })).not.toContainElement(control);

        fireEvent.click(control);
        expect(onControlClick).toHaveBeenCalledOnce();
        expect(onClick).not.toHaveBeenCalled();
    });
});

describe('DawBrowserLinkRow', () => {
    const renderLinkRow = () =>
        render(
            <TooltipProvider delayDuration={0}>
                <DawBrowserLinkRow
                    label="Test Source"
                    description="Test Description"
                    href="https://example.com/samples"
                />
            </TooltipProvider>
        );

    it('is a link that opens another site in a new tab', () => {
        renderLinkRow();

        const link = screen.getByRole('link', { name: 'Test Source' });

        expect(link).toHaveAttribute('href', 'https://example.com/samples');
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        expect(link).toHaveAccessibleDescription('Test Description');
        expect(link).not.toHaveAttribute('title');
    });

    it('shows a tooltip carrying the full name and the description, and still describes the link once', async () => {
        renderLinkRow();
        const link = screen.getByRole('link');

        fireEvent.pointerMove(link, { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Test Source: Test Description');
        expect(link).toHaveAccessibleDescription('Test Description');
    });

    it('keeps an additional description when the tooltip opens', async () => {
        render(
            <TooltipProvider delayDuration={0}>
                <DawBrowserLinkRow
                    label="Test Source"
                    description="Test Description"
                    href="https://example.com"
                    additionalDescriptionId="terms"
                />
                <span id="terms">Check each sample</span>
            </TooltipProvider>
        );
        const link = screen.getByRole('link');
        expect(link).toHaveAccessibleDescription('Test Description Check each sample');

        fireEvent.pointerMove(link, { pointerType: 'mouse' });
        expect(await screen.findByRole('tooltip')).toHaveTextContent('Test Source: Test Description');
        expect(link).toHaveAccessibleDescription('Test Description Check each sample');
    });

    it('draws no glyph: the name comes first and the only mark says it leaves the app', () => {
        const { container } = renderLinkRow();

        const marks = container.querySelectorAll('svg');

        expect(screen.getByRole('link').firstElementChild).toHaveTextContent('Test Source');
        expect(marks).toHaveLength(1);
        expect(marks[0]).toHaveClass('lucide-external-link');
        expect(marks[0]).toHaveAttribute('aria-hidden', 'true');
    });

    it('wears exactly the classes of a button row', () => {
        renderLinkRow();
        const { row } = renderRow({ count: undefined });

        expect(screen.getByRole('link').className).toBe(row.className);
    });
});
