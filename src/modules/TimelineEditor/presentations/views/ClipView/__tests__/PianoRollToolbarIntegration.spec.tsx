import { useRef, useState } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { ROW_HEIGHT } from '../../../helpers/pianoRollConstants';
import { PianoRollToolbar } from '../PianoRollToolbar';

function ControlledToolbar() {
    const [snap, setSnap] = useState(0.25);
    const [root, setRoot] = useState(0);
    const [scale, setScale] = useState('chromatic');
    const [rowHeight, setRowHeight] = useState(ROW_HEIGHT);
    const optionsRef = useRef<HTMLButtonElement>(null);
    return (
        <PianoRollToolbar
            clipSlot={null}
            optionsRef={optionsRef}
            tool="select"
            onChooseTool={vi.fn()}
            chordType="major"
            onChordTypeChange={vi.fn()}
            gridSnap={snap}
            onGridSnapChange={setSnap}
            scaleRoot={root}
            onScaleRootChange={setRoot}
            scaleType={scale}
            onScaleTypeChange={setScale}
            isFolded={false}
            onToggleFolded={vi.fn()}
            constrainToScale={false}
            onToggleConstrainToScale={vi.fn()}
            showGhostNotes={false}
            onToggleGhostNotes={vi.fn()}
            notePreviewEnabled={false}
            onToggleNotePreview={vi.fn()}
            zoom={1}
            onZoomChange={vi.fn()}
            rowHeight={rowHeight}
            onRowHeightChange={setRowHeight}
            firstLane={{ shown: true, name: 'Velocity', onToggle: vi.fn() }}
            showExpressionView={false}
            onToggleExpressionView={vi.fn()}
            activeExpressionLane="velocity"
            onActiveExpressionLaneChange={vi.fn()}
            mpeExpressionLanes={[]}
            onOpenNavigator={vi.fn()}
        />
    );
}

const chooseSnap = (label: string): void => {
    fireEvent.keyDown(screen.getByTestId('toolbar-snap'), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitemradio', { name: label }));
};

describe('Piano roll toolbar controls', () => {
    // Covers the static zoom and snap obligations from pianoRollZoomTestId.
    it('renders the real slider and transitions the controlled snap', () => {
        render(<ControlledToolbar />, { wrapper: TooltipProvider });
        const zoom = screen.getByTestId('toolbar-zoom');
        const slider = within(zoom).getByRole('slider', { name: 'Horizontal zoom' });
        expect(slider).toHaveAttribute('aria-valuemin', '25');
        expect(slider).toHaveAttribute('aria-valuemax', '400');
        expect(slider).toHaveAttribute('aria-valuenow', '100');
        const snap = screen.getByTestId('toolbar-snap');
        expect(snap).toHaveAccessibleName('Snap 1/16');
        fireEvent.keyDown(snap, { key: 'Enter' });
        for (const label of ['1/4', '1/8', '1/16', '1/32']) {
            expect(screen.getByRole('menuitemradio', { name: label })).toBeInTheDocument();
        }
        fireEvent.click(screen.getByRole('menuitemradio', { name: '1/32' }));
        expect(snap).toHaveAccessibleName('Snap 1/32');
        chooseSnap('1/16');
        expect(snap).toHaveAccessibleName('Snap 1/16');
    });

    it('offers a keyboard-operable vertical scale with both boundaries', () => {
        render(<ControlledToolbar />, { wrapper: TooltipProvider });
        const slider = screen.getByRole('slider', { name: 'Vertical zoom' });
        expect(slider).toHaveAttribute('aria-valuenow', '16');
        fireEvent.keyDown(slider, { key: 'Home' });
        expect(slider).toHaveAttribute('aria-valuenow', '8');
        fireEvent.keyDown(slider, { key: 'End' });
        expect(slider).toHaveAttribute('aria-valuenow', '32');
        fireEvent.keyDown(slider, { key: 'ArrowDown' });
        expect(slider).toHaveAttribute('aria-valuenow', '31');
    });

    it('updates the real root and scale selectors', () => {
        render(<ControlledToolbar />, { wrapper: TooltipProvider });
        const slot = screen.getByTestId('toolbar-scale');
        expect(slot).toHaveTextContent('Chromatic');
        fireEvent.click(slot);
        const root = screen.getByRole('radiogroup', { name: 'Scale root note' });
        const scale = screen.getByRole('radiogroup', { name: 'Scale type' });
        expect(within(root).getByRole('radio', { name: 'C' })).toHaveAttribute('aria-checked', 'true');
        expect(within(scale).getByRole('radio', { name: 'Chromatic' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(within(root).getByRole('radio', { name: 'D#' }));
        fireEvent.click(within(scale).getByRole('radio', { name: 'Minor' }));
        expect(within(root).getByRole('radio', { name: 'D#' })).toHaveAttribute('aria-checked', 'true');
        expect(within(scale).getByRole('radio', { name: 'Minor' })).toHaveAttribute('aria-checked', 'true');
        expect(slot).toHaveTextContent('D# Minor');
    });
});
