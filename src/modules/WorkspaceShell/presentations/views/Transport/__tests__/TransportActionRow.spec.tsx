import { createRef } from 'react';

import { render } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { defaultTransportState } from '#/modules/Transport/useCases';

import { TransportActionRow } from '../TransportActionRow';

vi.mock('#/modules/TimelineEditor/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/TimelineEditor/presentations/views')>()),
    TempoEditor: () => <div data-testid="tempo-editor" />,
}));

vi.mock('../PlayheadDisplay', () => ({
    PlayheadDisplay: () => <div data-testid="playhead-display" />,
}));

vi.mock('../TransportOutputMeter', () => ({
    TransportOutputMeter: () => <div data-testid="transport-output-meter" />,
}));

vi.mock('../AutoScrollToggle', () => ({
    AutoScrollToggle: () => <button type="button" data-testid="autoscroll-toggle" />,
}));

vi.mock('../../ToolSelector', () => ({
    ToolSelector: () => <div data-testid="tool-selector" />,
}));

vi.mock('../TransportControls', () => ({
    TransportControls: () => <div data-testid="transport-controls" />,
}));

describe('TransportActionRow', () => {
    it('marks the transport action row root container with data-selection-delete-scope', () => {
        const triggerRef = createRef<HTMLButtonElement>();
        const surfaceRef = createRef<HTMLDivElement>();
        const { container } = render(
            <TooltipProvider>
                <TransportActionRow
                    layout="wide"
                    transport={defaultTransportState}
                    timeDisplayMode="musical"
                    isAudioRecording={false}
                    anyTrackArmed={false}
                    anyMidiTrackArmed={false}
                    hasTimelineSurface={true}
                    rippleEditing={false}
                    more={{
                        open: false,
                        onOpenChange: () => undefined,
                        triggerRef,
                        surfaceRef,
                    }}
                />
            </TooltipProvider>
        );

        const row = container.querySelector('.transport-bar__action-row');
        expect(row).not.toBeNull();
        expect(row).toHaveAttribute('data-selection-delete-scope', '');
    });
});
