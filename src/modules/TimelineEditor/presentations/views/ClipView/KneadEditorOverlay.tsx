import { type ReactElement, type ReactNode, type RefCallback } from 'react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeAddDeviceAction } from '#/modules/Arrangement/useCases';
import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';

import { type KneadAnalysisStatus } from './knead/useKneadEditorAnalysis';

const ACTION_STATE_COPY = {
    failed: { message: 'Pitch analysis failed.', actionLabel: 'Try Again' },
    'no-buffer': { message: 'No audio buffer available for pitch analysis.', actionLabel: 'Try Again' },
    idle: { message: 'Ready to analyze pitch.', actionLabel: 'Analyze Pitch' },
} as const;

/** Words and a button lying on the display, which stays in view and scrolls under them. */
function KneadDisplayMessage({ children }: { children: ReactNode }): ReactElement {
    return (
        <Stack
            align="center"
            justify="center"
            gap={2}
            className="pointer-events-none absolute inset-0 z-30 px-4 text-center text-xs text-[var(--color-piano-roll-ink)] *:pointer-events-auto"
        >
            {children}
        </Stack>
    );
}

function renderAnalyzingMessage(analysisProgress: number): ReactElement {
    const percent = Math.round(analysisProgress * 100);

    return (
        <KneadDisplayMessage>
            <p className="text-text-name">Analyzing pitch tracking data...</p>
            <p className="tabular-nums">{percent}%</p>
            <div
                role="progressbar"
                aria-label="Pitch analysis"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-0.5 w-24 overflow-hidden bg-[var(--color-piano-roll-line-bar)]"
            >
                <div className="h-full bg-[var(--color-piano-roll-ink)]" style={{ width: `${String(percent)}%` }} />
            </div>
        </KneadDisplayMessage>
    );
}

type KneadEditorOverlayProps = {
    hasKnead: boolean;
    trackId: string;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    analysisProgress: number;
    analysisStatus: KneadAnalysisStatus;
    onRetryAnalysis: () => void;
    /** Each of these buttons is gone once it has worked. */
    buttonRef?: RefCallback<HTMLButtonElement>;
};

export const KneadEditorOverlay = ({
    hasKnead,
    trackId,
    kneadState,
    contour,
    analysisProgress,
    analysisStatus,
    onRetryAnalysis,
    buttonRef,
}: KneadEditorOverlayProps): ReactElement | null => {
    if (!hasKnead) {
        return (
            <KneadDisplayMessage>
                <p className="text-text-name">Pitch Correction Disabled</p>
                <p className="max-w-xs">
                    Enable Knead on this track to analyze and edit the pitch of this audio clip in real-time.
                </p>
                <Button
                    ref={buttonRef}
                    onClick={() => {
                        void executeAddDeviceAction(trackId, 'knead');
                    }}
                    variant="default"
                    size="sm"
                >
                    Enable Pitch Editor
                </Button>
            </KneadDisplayMessage>
        );
    }
    if (!kneadState || kneadState.blobs.length === 0) {
        // A contour means analysis already ran. If it produced no blobs the
        // clip simply has no qualifying voiced pitch — show a terminal
        // message, not the perpetual "analysing" state (which would imply
        // a run that never ends; the analysis effect no longer re-fires once
        // a contour exists).
        if (contour) {
            return (
                <KneadDisplayMessage>
                    <p className="text-text-name">No pitch detected in this clip.</p>
                </KneadDisplayMessage>
            );
        }
        if (analysisStatus !== 'running') {
            const copy = ACTION_STATE_COPY[analysisStatus];
            return (
                <KneadDisplayMessage>
                    <p className="text-text-name">{copy.message}</p>
                    <Button ref={buttonRef} onClick={onRetryAnalysis} variant="default" size="sm">
                        {copy.actionLabel}
                    </Button>
                </KneadDisplayMessage>
            );
        }
        return renderAnalyzingMessage(analysisProgress);
    }
    return null;
};
