import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';

import { LoopSlotMoreMenu } from '../LoopSlotMoreMenu';

import type { LoopSlot } from '../../../stores/loopStationStore';

// The shared setup draws tooltips as their bare children, which would hide one taking Escape.
vi.unmock('#/components/ui/tooltip');
vi.mock('../../../useCases/loopStation/stopSlot', () => ({ stopSlot: vi.fn() }));

const slot: LoopSlot = {
    id: 'slot-1',
    trackId: 't1',
    row: 0,
    column: 0,
    state: 'playing',
    lengthBeats: 4,
    layers: [{ id: 'layer', layerIndex: 0, recordedAt: '', muted: false, volume: 1 }],
    loopCount: 0,
    volume: 1,
    quantize: true,
    fadeBeats: 0,
};

describe('LoopSlotMoreMenu', () => {
    it('leaves Escape on a focused More key with lowered feedback for the handler that stops all loops', () => {
        render(
            <TooltipProvider>
                <LoopSlotMoreMenu
                    ref={null}
                    slot={slot}
                    slotNumber={1}
                    trackName="Drums"
                    offersStop={false}
                    focusTargetRef={{ current: null }}
                    feedback={60}
                    onFeedbackChange={vi.fn()}
                    onClear={vi.fn()}
                />
            </TooltipProvider>
        );
        const more = screen.getByRole('button', { name: /^More actions for slot 1 on Drums/ });
        act(() => more.focus());

        // False would mean something called preventDefault, which the global handler reads as spent.
        expect(fireEvent.keyDown(more, { key: 'Escape' })).toBe(true);
    });

    it('ignores a held Enter on a menu row', () => {
        const redoSlot: LoopSlot = { ...slot, overdubHistory: 'redo' };
        render(
            <TooltipProvider>
                <LoopSlotMoreMenu
                    ref={null}
                    slot={redoSlot}
                    slotNumber={1}
                    trackName="Drums"
                    offersStop={false}
                    focusTargetRef={{ current: null }}
                    feedback={100}
                    onFeedbackChange={vi.fn()}
                    onClear={vi.fn()}
                />
            </TooltipProvider>
        );
        fireEvent.click(screen.getByRole('button', { name: /^More actions for slot 1 on Drums/ }), { detail: 0 });
        const redo = screen.getByRole('button', { name: 'Redo last layer on slot 1 for Drums' });

        expect(fireEvent.keyDown(redo, { key: 'Enter', repeat: true })).toBe(false);
        expect(fireEvent.keyDown(redo, { key: 'Enter' })).toBe(true);
    });

    it.each(['Enter', ' '])('refuses the repeats of a held %j on the More button, and no other key’s', (key) => {
        render(
            <TooltipProvider>
                <LoopSlotMoreMenu
                    ref={null}
                    slot={slot}
                    slotNumber={1}
                    trackName="Drums"
                    offersStop={false}
                    focusTargetRef={{ current: null }}
                    feedback={100}
                    onFeedbackChange={vi.fn()}
                    onClear={vi.fn()}
                />
            </TooltipProvider>
        );
        const more = screen.getByRole('button', { name: /^More actions for slot 1 on Drums/ });

        expect(fireEvent.keyDown(more, { key })).toBe(true);
        expect(fireEvent.keyDown(more, { key, repeat: true })).toBe(false);
        expect(fireEvent.keyDown(more, { key: 'Tab', repeat: true })).toBe(true);
    });
});
