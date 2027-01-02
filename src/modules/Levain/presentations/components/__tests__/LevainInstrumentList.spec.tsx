import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { LevainInstrumentList } from '../LevainInstrumentList';

import type { LevainLoadFailure } from '../../../models/LevainBankSummary';
import type { InstrumentId, MicPositionType } from '../../../models/LevainPatch';

type ListRenderOptions = {
    instrumentId?: InstrumentId;
    sampleLoadProgress?: number | null;
    loadedMicPositions?: readonly (MicPositionType | null)[] | null;
    loadFailure?: LevainLoadFailure | null;
};

function renderOpenList(options: ListRenderOptions = {}) {
    const onChooseInstrument = vi.fn();
    const { unmount } = render(
        <LevainInstrumentList
            instrumentId={options.instrumentId ?? 'violin-1'}
            sampleLoadProgress={options.sampleLoadProgress ?? null}
            loadedMicPositions={options.loadedMicPositions === undefined ? ['close'] : options.loadedMicPositions}
            loadFailure={options.loadFailure ?? null}
            onChooseInstrument={onChooseInstrument}
        />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Instruments' }));
    const dialog = screen.getByRole('dialog', { name: 'Levain instruments' });
    return { dialog, onChooseInstrument, unmount };
}

function instrumentButtons(dialog: HTMLElement): HTMLElement[] {
    return within(within(dialog).getByRole('group', { name: 'Instruments' })).getAllByRole('button');
}

describe('LevainInstrumentList', () => {
    it('opens from Instruments and shows the family filter buttons in order', () => {
        const { dialog } = renderOpenList();
        const families = within(dialog).getByRole('group', { name: 'Filter instruments by family' });

        const familyNames = within(families)
            .getAllByRole('button')
            .map((button) => button.textContent);
        expect(familyNames).toEqual(['All', 'Strings', 'Woodwinds', 'Brass', 'Percussion']);
        expect(within(families).getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(dialog).getByText('Samples: Ready')).toBeInTheDocument();
    });

    it('filters by search, clears search, and announces when no instruments match', () => {
        const { dialog } = renderOpenList();
        const search = within(dialog).getByRole('searchbox', { name: 'Search Levain instruments' });

        fireEvent.change(search, { target: { value: 'harp' } });
        expect(within(dialog).getByRole('status')).toHaveTextContent('No instruments match.');
        const listGroup = within(dialog).getByRole('group', { name: 'Instruments' });
        expect(listGroup.querySelectorAll('button')).toHaveLength(0);

        fireEvent.click(within(dialog).getByRole('button', { name: 'Clear search' }));
        expect(within(dialog).queryByRole('status')).not.toBeInTheDocument();
        expect(instrumentButtons(dialog)).toHaveLength(17);
    });

    it('displays ready, progress, no-bank, and error sample states and dims unready dots', () => {
        const ready = renderOpenList({ loadedMicPositions: ['close'] });
        expect(within(ready.dialog).getByText('Samples: Ready')).toBeInTheDocument();
        ready.unmount();

        const noBank = renderOpenList({ loadedMicPositions: null });
        expect(within(noBank.dialog).getByText('Samples: No bank')).toBeInTheDocument();
        noBank.unmount();

        const loading = renderOpenList({
            instrumentId: 'cello',
            sampleLoadProgress: 0.43,
            loadedMicPositions: null,
        });
        expect(within(loading.dialog).getByText('Samples: 43%')).toBeInTheDocument();
        const celloWedge = loading.dialog.querySelector('[data-wedge="cello"]')!;
        const waitingDots = celloWedge.querySelectorAll('circle[class*="--levain-seat-wait"]');
        expect(waitingDots).toHaveLength(131 - Math.round(131 * 0.43));
        loading.unmount();

        const errored = renderOpenList({
            instrumentId: 'cello',
            loadedMicPositions: ['close'],
            loadFailure: { of: 'live-bank', message: 'Failed to fetch manifest' },
        });
        expect(within(errored.dialog).getByText('Samples: Error')).toBeInTheDocument();
        expect(within(errored.dialog).getByRole('alert')).toHaveTextContent('Failed to fetch manifest');
        const erroredCello = errored.dialog.querySelector('[data-wedge="cello"]')!;
        expect(erroredCello.querySelectorAll('circle[class*="--levain-seat-wait"]')).toHaveLength(131);
        errored.unmount();

        const renderFailed = renderOpenList({
            instrumentId: 'cello',
            loadedMicPositions: ['close'],
            loadFailure: { of: 'render', message: 'Render manifest missing' },
        });
        expect(within(renderFailed.dialog).getByText('Samples: Error')).toBeInTheDocument();
        expect(within(renderFailed.dialog).getByRole('alert')).toHaveTextContent('Render manifest missing');
        const renderFailedCello = renderFailed.dialog.querySelector('[data-wedge="cello"]')!;
        expect(renderFailedCello.querySelectorAll('circle[class*="--levain-seat-wait"]')).toHaveLength(0);
        renderFailed.unmount();
    });

    it('chooses an instrument when its SVG wedge is clicked', () => {
        const { dialog, onChooseInstrument } = renderOpenList();
        const tubaWedge = dialog.querySelector('[data-wedge="tuba"]')!;

        fireEvent.click(tubaWedge);

        expect(onChooseInstrument).toHaveBeenCalledExactlyOnceWith('tuba', 'Tuba');
    });

    it('renders pointer-hittable accessible buttons that choose and hover their wedges', () => {
        const { dialog, onChooseInstrument } = renderOpenList();
        expect(within(dialog).getByRole('group', { name: 'Instruments' })).not.toHaveClass('sr-only');

        const cellos = within(dialog).getByRole('button', { name: 'Cellos', exact: true });
        fireEvent.pointerEnter(cellos);
        expect(within(dialog).getByText('Long, Spiccato, Pizzicato')).toBeInTheDocument();
        fireEvent.pointerLeave(cellos);
        expect(within(dialog).queryByText('Long, Spiccato, Pizzicato')).not.toBeInTheDocument();

        fireEvent.click(cellos);
        expect(onChooseInstrument).toHaveBeenCalledExactlyOnceWith('cello', 'Cellos');
    });

    it('navigates instruments with arrow, Home, and End keys, focusing the wedge and showing its tip', () => {
        const { dialog } = renderOpenList();
        const buttons = instrumentButtons(dialog);
        const first = buttons[0]!;
        act(() => first.focus());

        expect(dialog.querySelector('[data-wedge="violin-1"] path')).toHaveClass('stroke-ring');
        expect(within(dialog).getByText('Long, Spiccato, Pizzicato, Tremolo')).toBeInTheDocument();

        fireEvent.keyDown(first, { key: 'ArrowRight' });
        expect(buttons[1]).toHaveFocus();
        expect(dialog.querySelector('[data-wedge="violin-2"] path')).toHaveClass('stroke-ring');

        fireEvent.keyDown(buttons[1]!, { key: 'ArrowLeft' });
        expect(first).toHaveFocus();

        fireEvent.keyDown(first, { key: 'End' });
        expect(buttons[16]).toHaveFocus();
        expect(dialog.querySelector('[data-wedge="marimba"] path')).toHaveClass('stroke-ring');
        expect(within(dialog).getByText('Long')).toBeInTheDocument();

        fireEvent.keyDown(buttons[16]!, { key: 'Home' });
        expect(first).toHaveFocus();
    });

    it('shows the articulation tooltip while hovering a wedge and hides it on leave', () => {
        const { dialog } = renderOpenList();
        const clarinetWedge = dialog.querySelector('[data-wedge="clarinet"]')!;

        fireEvent.pointerEnter(clarinetWedge);
        expect(within(dialog).getByText('Long, Staccato')).toBeInTheDocument();

        fireEvent.pointerLeave(clarinetWedge);
        expect(within(dialog).queryByText('Long, Staccato')).not.toBeInTheDocument();
    });

    it('clears search on first Escape and closes while restoring focus on the next Escape', async () => {
        const { dialog } = renderOpenList();
        const search = within(dialog).getByRole('searchbox', { name: 'Search Levain instruments' });
        fireEvent.change(search, { target: { value: 'cello' } });
        act(() => search.focus());

        fireEvent.keyDown(search, { key: 'Escape', code: 'Escape' });

        expect(screen.getByRole('dialog', { name: 'Levain instruments' })).toBeVisible();
        expect(search).toHaveValue('');

        fireEvent.keyDown(search, { key: 'Escape', code: 'Escape' });

        await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Levain instruments' })).toBeNull());
        await waitFor(() => expect(screen.getByRole('button', { name: 'Instruments' })).toHaveFocus());
    });
});
