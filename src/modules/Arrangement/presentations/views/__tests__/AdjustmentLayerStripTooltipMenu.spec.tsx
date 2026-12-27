import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LONG_PRESS_MS } from '#/components/daw/useLongPress';
import { TooltipProvider } from '#/components/ui/tooltip';

import { adjustmentLayerStore } from '../../../stores/adjustmentLayer';
import { AdjustmentLayerStrip } from '../AdjustmentLayerStrip';

const mocks = vi.hoisted(() => ({ executeUserAppAction: vi.fn() }));

// The suite stubs tooltips out; a real one is portalled, which is what this is about.
vi.unmock('#/components/ui/tooltip');

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

beforeEach(() => {
    vi.clearAllMocks();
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
    vi.useRealTimers();
    cleanup();
    adjustmentLayerStore.set({ layers: [] });
});

const openKeyTooltip = async (): Promise<HTMLElement> => {
    render(
        <TooltipProvider>
            <AdjustmentLayerStrip pixelsPerBeat={20} scrollX={0} />
        </TooltipProvider>
    );
    fireEvent.focus(screen.getByRole('button', { name: 'Disable layer' }));
    return screen.findByRole('tooltip');
};

describe('a right-click inside a layer key tooltip', () => {
    it('opens no layer menu', async () => {
        fireEvent.contextMenu(await openKeyTooltip());

        expect(screen.queryByTestId('adjustment-layer-context-menu')).not.toBeInTheDocument();
    });
});

describe('a plain press inside a layer key tooltip', () => {
    it('adds no region on an Alt+click', async () => {
        fireEvent.click(await openKeyTooltip(), { altKey: true, button: 0, clientX: 200 });

        expect(mocks.executeUserAppAction).not.toHaveBeenCalled();
    });

    it('opens no layer menu on a long press', async () => {
        const tooltip = await openKeyTooltip();
        vi.useFakeTimers();

        fireEvent.pointerDown(tooltip, { pointerType: 'touch', pointerId: 1, clientX: 200, clientY: 10 });
        act(() => {
            vi.advanceTimersByTime(LONG_PRESS_MS);
        });

        expect(screen.queryByTestId('adjustment-layer-context-menu')).not.toBeInTheDocument();
    });
});
