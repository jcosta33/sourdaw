import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '#/components/ui/tooltip';
import { gainEnvelopeStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { ClipGainEnvelopeSection } from '../ClipGainEnvelopeSection';

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        executeUserAppAction: vi.fn(),
    };
});

const renderSection = (clipId: string, duration = 8) =>
    render(
        <TooltipProvider delayDuration={0}>
            <ClipGainEnvelopeSection clipId={clipId} duration={duration} />
        </TooltipProvider>
    );

describe('ClipGainEnvelopeSection (integration)', () => {
    beforeEach(() => {
        vi.mocked(executeUserAppAction).mockImplementation((action) => {
            const handlers = getArrangementHandlers();
            switch (action.type) {
                case 'addGainEnvelopePoint':
                    handlers.addGainEnvelopePoint.execute(action);
                    break;
                case 'removeGainEnvelopePoint':
                    handlers.removeGainEnvelopePoint.execute(action);
                    break;
                case 'toggleClipGainEnvelope':
                    handlers.toggleClipGainEnvelope.execute(action);
                    break;
                case 'resetClipGainEnvelope':
                    handlers.resetClipGainEnvelope.execute(action);
                    break;
                default:
                    throw new Error(`Unhandled action in integration test mock: ${action.type}`);
            }
            return Promise.resolve(undefined);
        });
    });
    it('adds a midpoint breakpoint, refreshes immediately, disables Add breakpoint, and ignores repeat clicks', () => {
        const clipId = 'clip-8779-add-midpoint';
        renderSection(clipId, 8);

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();

        fireEvent.click(screen.getByLabelText('Add breakpoint'));

        expect(screen.getByText('Enabled · 2 points')).toBeInTheDocument();
        expect(screen.getByText('@4.0')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        fireEvent.click(screen.getByLabelText('Add breakpoint'));

        expect(screen.getByText('Enabled · 2 points')).toBeInTheDocument();
        expect(screen.getAllByText('@4.0')).toHaveLength(1);
        expect(gainEnvelopeStore.value?.envelopes[clipId]?.points).toHaveLength(2);
    });

    it('removes a midpoint breakpoint, refreshes immediately, and re-enables Add breakpoint', () => {
        const clipId = 'clip-8779-remove-midpoint';
        renderSection(clipId, 8);

        fireEvent.click(screen.getByLabelText('Add breakpoint'));
        expect(screen.getByText('Enabled · 2 points')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        fireEvent.click(screen.getByLabelText('Remove breakpoint at beat 4'));

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.queryByText('@4.0')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();
    });

    it('toggles envelope enabled state and updates label and aria-label immediately', () => {
        const clipId = 'clip-8779-toggle';
        renderSection(clipId, 8);

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.getByLabelText('Disable gain envelope')).toBeInTheDocument();

        fireEvent.click(screen.getByLabelText('Disable gain envelope'));

        expect(screen.getByText('Disabled · 1 point')).toBeInTheDocument();
        expect(screen.getByLabelText('Enable gain envelope')).toBeInTheDocument();

        fireEvent.click(screen.getByLabelText('Enable gain envelope'));

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.getByLabelText('Disable gain envelope')).toBeInTheDocument();
    });

    it('refreshes list, count, and Add breakpoint disabled state on undo/redo replay via setClipGainEnvelope', () => {
        const clipId = 'clip-8779-undo-redo';
        const handlers = getArrangementHandlers();
        renderSection(clipId, 8);

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();

        act(() => {
            handlers.setClipGainEnvelope.execute({
                type: 'setClipGainEnvelope',
                payload: {
                    clipId,
                    envelope: {
                        clipId,
                        enabled: true,
                        points: [
                            { id: 'gep-start', beatOffset: 0, gainDb: 0 },
                            { id: 'gep-mid', beatOffset: 4, gainDb: -3 },
                        ],
                    },
                },
            });
        });

        expect(screen.getByText('Enabled · 2 points')).toBeInTheDocument();
        expect(screen.getByText('@4.0')).toBeInTheDocument();
        expect(screen.getByText('-3.0 dB')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        act(() => {
            handlers.setClipGainEnvelope.execute({
                type: 'setClipGainEnvelope',
                payload: {
                    clipId,
                    envelope: null,
                },
            });
        });

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.queryByText('@4.0')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();
    });

    it('resets the envelope back to Enabled · 1 point and re-enables Add breakpoint', () => {
        const clipId = 'clip-8779-reset';
        renderSection(clipId, 8);

        fireEvent.click(screen.getByLabelText('Add breakpoint'));
        expect(screen.getByText('Enabled · 2 points')).toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeDisabled();

        fireEvent.click(screen.getByLabelText('Reset gain envelope'));

        expect(screen.getByText('Enabled · 1 point')).toBeInTheDocument();
        expect(screen.queryByText('@4.0')).not.toBeInTheDocument();
        expect(screen.getByLabelText('Add breakpoint')).toBeEnabled();
    });
});
