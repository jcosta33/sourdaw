import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MeasuredPreviewAudition } from '../MeasuredPreviewAudition';

const mocks = vi.hoisted(() => ({
    start: vi.fn(),
    stop: vi.fn(),
    selections: [] as readonly string[][],
    excerptSeconds: null as number | null,
    measuredRange: null as {
        startBeat: number;
        endBeat: number;
        sectionId: string | null;
        sectionName: string | null;
    } | null,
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
                    measuredRange: mocks.measuredRange,
                    reason: available ? null : 'Re-preview the selected actions to obtain their exact measured audio.',
                },
                ...mocks.otherTargets.map((target) => ({
                    ...target,
                    available: target.reason === null,
                    baselineLufs: -12,
                    proposalLufs: -12,
                    matchedLufs: -12,
                    excerptSeconds: null,
                    measuredRange: null,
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
        mocks.measuredRange = null;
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

    it('keeps whole-arrangement notes at matched loudness and the legacy excerpt notice', () => {
        const view = render(<MeasuredPreviewAudition {...input} />);
        expect(screen.getByText('Hear the measured proposal before confirming')).toHaveClass('text-text-name');
        expect(screen.getByText('Loudness matched at -16.0 LUFS')).toBeInTheDocument();
        expect(screen.queryByText(/^Plays the loudest/u)).toBeNull();
        expect(screen.queryByText(/beats/u)).toBeNull();
        mocks.excerptSeconds = 42.6;
        view.rerender(<MeasuredPreviewAudition {...input} selectedIntentGroupIds={['gain', 'trim']} />);
        expect(screen.getByText('Plays the loudest 43 seconds of the measured part')).toBeInTheDocument();
        expect(screen.getByText('Loudness matched at -16.0 LUFS')).toBeInTheDocument();
        expect(screen.queryByText(/beats/u)).toBeNull();
        expect(screen.queryByText(/baseline excerpt lasts/u)).toBeNull();
    });

    it.each([
        ['Chorus', 'chorus', 'Plays the complete Chorus (beats 4–8)', 'Plays an excerpt of Chorus (beats 4–8)'],
        [null, null, 'Plays the full measured range (beats 4–8)', 'Plays an excerpt of the measured range (beats 4–8)'],
    ] as const)(
        'identifies the measured bounds for %s without promising an excerpt covers them all',
        (sectionName, sectionId, whole, excerpt) => {
            mocks.measuredRange = { startBeat: 4, endBeat: 8, sectionName, sectionId };
            const view = render(<MeasuredPreviewAudition {...input} />);
            expect(screen.getByText(whole)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Proposal' })).toBeEnabled();

            mocks.excerptSeconds = 1.25;
            view.rerender(<MeasuredPreviewAudition {...input} />);
            expect(screen.queryByText(whole)).toBeNull();
            expect(screen.getByText(`${excerpt}. The baseline excerpt lasts about 1 second.`)).toBeInTheDocument();

            mocks.excerptSeconds = 42.6;
            view.rerender(<MeasuredPreviewAudition {...input} />);
            expect(screen.getByText(`${excerpt}. The baseline excerpt lasts about 43 seconds.`)).toBeInTheDocument();
            expect(screen.getByRole('button', { name: 'Baseline' })).toBeEnabled();
        }
    );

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
