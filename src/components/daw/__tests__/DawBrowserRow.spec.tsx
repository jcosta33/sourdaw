import { type ComponentProps } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { Music2 } from 'lucide-react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { DawBrowserRow } from '../DawBrowserRow';
import { FOCUS_ROW_CLASS_NAME } from '../rowState';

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

    it('shows the description as a tooltip under the pointer', async () => {
        const { row } = renderRow();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

        fireEvent.pointerMove(row, { pointerType: 'mouse' });

        expect(await screen.findByRole('tooltip')).toHaveTextContent('Test Description');
    });

    it('shows the tooltip on keyboard focus and still describes the row once', () => {
        const { row } = renderRow();

        focusRow(row, true);

        expect(screen.getByRole('tooltip')).toHaveTextContent('Test Description');
        expect(row).toHaveAccessibleDescription('Test Description');
    });

    it('shows no tooltip for focus that did not come from the keyboard', () => {
        const { row } = renderRow();

        focusRow(row, false);

        expect(row).toHaveFocus();
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    it('keeps the tooltip through the scroll that brings a focused row into view, and no later one', async () => {
        const { row, scroller } = renderRow();
        focusRow(row, true);

        fireEvent.scroll(scroller);
        expect(screen.getByRole('tooltip')).toHaveTextContent('Test Description');

        await nextFrame();
        fireEvent.scroll(scroller);
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    it('closes the tooltip on Escape, even in the frame the row took focus', () => {
        const { row } = renderRow();
        focusRow(row, true);

        fireEvent.keyDown(row, { key: 'Escape', code: 'Escape' });

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    });

    it('raises no tooltip where the row already shows what its description says', async () => {
        const { row } = renderRow({ hasTooltip: false });

        fireEvent.pointerMove(row, { pointerType: 'mouse' });
        focusRow(row, true);
        await nextFrame();

        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(row).not.toHaveAttribute('title');
        expect(row).toHaveAccessibleDescription('Test Description');
    });
});
