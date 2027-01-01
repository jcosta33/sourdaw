import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { setSoloMode } from '#/modules/Arrangement/useCases';

import { PlaybackOptionRows } from '../PlaybackOptionRows';

function OwnerRows() {
    return (
        <TooltipProvider>
            <PlaybackOptionRows
                barToggles={[]}
                holdsRippleAndFollow={false}
                overdubEnabled={false}
                overdubAvailable={false}
                metronomeVolume={0.5}
                countInBars={1}
            />
        </TooltipProvider>
    );
}

afterEach(() => {
    cleanup();
    setSoloMode('sip');
});

describe('Solo mode option', () => {
    // Covers the radio identities and transitions formerly in soloModeTestId.
    it('cycles the real solo owner through PFL and SIP without AFL', () => {
        setSoloMode('sip');
        render(<OwnerRows />);
        expect(screen.queryByTestId('solo-mode-afl')).toBeNull();
        const sip = screen.getByTestId('solo-mode-sip');
        const pfl = screen.getByTestId('solo-mode-pfl');
        expect(sip).toHaveAttribute('aria-checked', 'true');
        expect(pfl).toHaveAttribute('aria-checked', 'false');
        fireEvent.click(pfl);
        expect(sip).toHaveAttribute('aria-checked', 'false');
        expect(pfl).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(sip);
        expect(pfl).toHaveAttribute('aria-checked', 'false');
        expect(sip).toHaveAttribute('aria-checked', 'true');
    });
});
