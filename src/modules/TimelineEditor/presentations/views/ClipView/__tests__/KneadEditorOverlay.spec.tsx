import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';

import { KneadEditorOverlay } from '../KneadEditorOverlay';

const contour: PitchContour = {
    points: [],
    sample_rate: 48_000,
    hop_size: 256,
    algorithm: 'test',
};

const emptyKneadState: KneadClipState = {
    clipId: 'clip-1',
    blobs: [],
    retuneSpeedMs: 25,
    toleranceCents: 25,
    toleranceTimeMs: 30,
    humanizePercent: 40,
    formantPreserve: true,
};

describe('KneadEditorOverlay', () => {
    it('shows progress while analysis is running', () => {
        render(
            <KneadEditorOverlay
                hasKnead={true}
                trackId="track-1"
                kneadState={emptyKneadState}
                contour={undefined}
                analysisProgress={0.42}
                analysisStatus="running"
                onRetryAnalysis={vi.fn()}
            />
        );

        expect(screen.getByText('Analyzing pitch tracking data...')).toBeInTheDocument();
        expect(screen.getByText('42%')).toBeInTheDocument();
    });

    it('shows failed state with Try Again button when analysis fails', () => {
        const onRetryAnalysis = vi.fn();
        render(
            <KneadEditorOverlay
                hasKnead={true}
                trackId="track-1"
                kneadState={emptyKneadState}
                contour={undefined}
                analysisProgress={0}
                analysisStatus="failed"
                onRetryAnalysis={onRetryAnalysis}
            />
        );

        expect(screen.queryByText('Analyzing pitch tracking data...')).not.toBeInTheDocument();
        expect(screen.getByText('Pitch analysis failed.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        expect(onRetryAnalysis).toHaveBeenCalledTimes(1);
    });

    it('shows missing-audio message with Try Again button when no buffer is available', () => {
        const onRetryAnalysis = vi.fn();
        render(
            <KneadEditorOverlay
                hasKnead={true}
                trackId="track-1"
                kneadState={emptyKneadState}
                contour={undefined}
                analysisProgress={0}
                analysisStatus="no-buffer"
                onRetryAnalysis={onRetryAnalysis}
            />
        );

        expect(screen.queryByText('Analyzing pitch tracking data...')).not.toBeInTheDocument();
        expect(screen.getByText('No audio buffer available for pitch analysis.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
        expect(onRetryAnalysis).toHaveBeenCalledTimes(1);
    });

    it('shows neutral ready state with Analyze Pitch button when idle with no contour', () => {
        const onRetryAnalysis = vi.fn();
        render(
            <KneadEditorOverlay
                hasKnead={true}
                trackId="track-1"
                kneadState={emptyKneadState}
                contour={undefined}
                analysisProgress={0}
                analysisStatus="idle"
                onRetryAnalysis={onRetryAnalysis}
            />
        );

        expect(screen.queryByText('Analyzing pitch tracking data...')).not.toBeInTheDocument();
        expect(screen.getByText('Ready to analyze pitch.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Analyze Pitch' }));
        expect(onRetryAnalysis).toHaveBeenCalledTimes(1);
    });

    it('shows no pitch detected when contour exists with empty blobs', () => {
        render(
            <KneadEditorOverlay
                hasKnead={true}
                trackId="track-1"
                kneadState={emptyKneadState}
                contour={contour}
                analysisProgress={0}
                analysisStatus="idle"
                onRetryAnalysis={vi.fn()}
            />
        );

        expect(screen.getByText('No pitch detected in this clip.')).toBeInTheDocument();
    });

    it('shows disabled state when track has no Knead device', () => {
        render(
            <KneadEditorOverlay
                hasKnead={false}
                trackId="track-1"
                kneadState={emptyKneadState}
                contour={undefined}
                analysisProgress={0}
                analysisStatus="idle"
                onRetryAnalysis={vi.fn()}
            />
        );

        expect(screen.getByText('Pitch Correction Disabled')).toHaveClass('text-text-name');
    });
});
