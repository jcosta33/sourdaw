import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { adjustmentLayerStore } from '../../../stores/adjustmentLayer';
import { AdjustmentLayerStrip } from '../AdjustmentLayerStrip';

// The suite stubs tooltips out; a real one is portalled, which is what this is about.
vi.unmock('#/components/ui/tooltip');

describe('a right-click inside a layer key tooltip', () => {
    beforeEach(() => {
        adjustmentLayerStore.set({
            layers: [
                {
                    id: 'L1',
                    name: 'EQ Layer',
                    effectType: 'eq',
                    parameters: [],
                    affectedTrackIds: [],
                    insertionIndex: 0,
                    regions: [],
                    enabled: true,
                    mix: 1,
                    color: '#ff0000',
                },
            ],
        });
    });

    afterEach(() => {
        cleanup();
        adjustmentLayerStore.set({ layers: [] });
    });

    it('opens no layer menu', async () => {
        render(
            <TooltipProvider>
                <AdjustmentLayerStrip pixelsPerBeat={20} scrollX={0} />
            </TooltipProvider>
        );
        fireEvent.focus(screen.getByRole('button', { name: 'Disable layer' }));

        fireEvent.contextMenu(await screen.findByRole('tooltip'));

        expect(screen.queryByTestId('adjustment-layer-context-menu')).not.toBeInTheDocument();
    });
});
