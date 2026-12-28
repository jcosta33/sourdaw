import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MeasuredPreviewAudition } from '../MeasuredPreviewAudition';

const mocks = vi.hoisted(() => ({
    start: vi.fn(),
    stop: vi.fn(),
    selections: [] as readonly string[][],
    excerptSeconds: null as number | null,
    /** Targets listed after Drums: a playable one has no reason. */
    otherTargets: [] as readonly { targetId: string; targetName: string; reason: string | null }[],
}));
vi.mock('../../../useCases/startMeasuredPreviewAudition', () => ({
    startMeasuredPreviewAudition: mocks.start,
}));
vi.mock('../../../useCases/stopMeasuredPreviewAudition', () => ({
    stopMeasuredPreviewAudition: mocks.stop,
}));
vi.mock('../../../useCases/getMeasuredPreviewAuditionView', () => ({
    getMeasuredPreviewAuditionView: (input: { confirmationId: string; selectedIntentGroupIds: readonly string[] }) => {
        mocks.selections = [...mocks.selections, [...input.selectedIntentGroupIds]];
        const available = input.selectedIntentGroupIds.length === 2;
        return {
            confirmationId: input.confirmationId,
            phase: 'idle',
            side: null,
            targetId: null,
            error: null,
            reason: null,
            targets: [
                {
                    targetId: 'drums',
                    targetName: 'Drums',
                    available,
                    baselineLufs: -10,
                    proposalLufs: -16,
                    matchedLufs: -16,
                    excerptSeconds: mocks.excerptSeconds,
                    reason: available ? null : 'Re-preview the selected actions to obtain their exact measured audio.',
                },
                ...mocks.otherTargets.map((target) => ({
                    ...target,
                    available: target.reason === null,
                    baselineLufs: -12,
                    proposalLufs: -12,
                    matchedLufs: -12,
                    excerptSeconds: null,
                })),
            ],
        };
    },
}));

const input = { confirmationId: 'pending', selectedIntentGroupIds: ['gain', 'trim'], surface: 'chat' as const };

describe('connected measured audition controls', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.selections = [];
        mocks.excerptSeconds = null;
        mocks.otherTargets = [];
        mocks.start.mockResolvedValue({ status: 'playing' });
        mocks.stop.mockResolvedValue({ status: 'stopped' });
    });
    afterEach(cleanup);

    it('routes both retained sides with the exact confirmation and selected groups', async () => {
        render(<MeasuredPreviewAudition {...input} />);
        expect(screen.getByRole('region', { name: 'Measured audio comparison' })).toHaveAttribute(
            'data-confirmation-id',
            'pending'
        );
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Baseline' })));
        expect(mocks.start).toHaveBeenLastCalledWith({
            confirmationId: 'pending',
            targetId: 'drums',
            side: 'baseline',
            selectedIntentGroupIds: ['gain', 'trim'],
            surface: 'chat',
        });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Proposal' })));
        expect(mocks.start).toHaveBeenLastCalledWith({
            confirmationId: 'pending',
            targetId: 'drums',
            side: 'preview',
            selectedIntentGroupIds: ['gain', 'trim'],
            surface: 'chat',
        });
    });

    it('plays the chosen target, and shows why an unplayable one cannot be heard', async () => {
        mocks.otherTargets = [
            { targetId: 'bass', targetName: 'Bass', reason: 'This part is silent.' },
            { targetId: 'keys', targetName: 'Keys', reason: null },
        ];
        render(<MeasuredPreviewAudition {...input} />);
        const target = screen.getByRole('combobox', { name: 'Audition target' });

        fireEvent.change(target, { target: { value: 'bass' } });

        expect(screen.getByText('This part is silent.')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Baseline' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Proposal' })).toBeDisabled();

        fireEvent.change(target, { target: { value: 'keys' } });
        await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Proposal' })));

        expect(screen.queryByText('This part is silent.')).toBeNull();
        expect(mocks.start).toHaveBeenCalledExactlyOnceWith({
            confirmationId: 'pending',
            targetId: 'keys',
            side: 'preview',
            selectedIntentGroupIds: ['gain', 'trim'],
            surface: 'chat',
        });
    });

    it('says how much of the measured part an excerpt plays, and nothing when it plays all of it', () => {
        const view = render(<MeasuredPreviewAudition {...input} />);
        expect(screen.queryByText(/^Plays the loudest/u)).toBeNull();
        mocks.excerptSeconds = 42.6;
        view.rerender(<MeasuredPreviewAudition {...input} selectedIntentGroupIds={['gain', 'trim']} />);
        expect(screen.getByText('Plays the loudest 43 seconds of the measured part')).toBeInTheDocument();
    });

    it('disables stale full-batch PCM after its caller selects only a subset', () => {
        const view = render(<MeasuredPreviewAudition {...input} />);
        expect(screen.getByRole('button', { name: 'Baseline' })).toBeEnabled();
        view.rerender(<MeasuredPreviewAudition {...input} selectedIntentGroupIds={['gain']} />);
        expect(mocks.selections.at(-1)).toEqual(['gain']);
        expect(screen.getByRole('button', { name: 'Baseline' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Proposal' })).toBeDisabled();
        expect(mocks.start).not.toHaveBeenCalled();
    });

    it('retires only what its own surface started for its confirmation when the connected view unmounts', () => {
        const view = render(<MeasuredPreviewAudition {...input} />);
        view.unmount();
        expect(mocks.stop).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'pending', surface: 'chat' });
    });

    // Red when a target change stops only this surface's audition, leaving the other surface's playing.
    it('stops the proposal whichever surface started it when the target changes', () => {
        render(<MeasuredPreviewAudition {...input} />);
        fireEvent.change(screen.getByRole('combobox', { name: 'Audition target' }), { target: { value: 'drums' } });
        expect(mocks.stop).toHaveBeenLastCalledWith({ confirmationId: 'pending' });
    });
});
