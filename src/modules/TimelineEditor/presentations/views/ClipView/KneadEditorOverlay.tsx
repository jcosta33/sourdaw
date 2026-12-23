import { type ReactElement } from 'react';

import { Mic } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeAddDeviceAction } from '#/modules/Arrangement/useCases';
import { type KneadClipState, type PitchContour } from '#/modules/Knead/stores';

import { type KneadAnalysisStatus } from './knead/useKneadEditorAnalysis';

type KneadEditorOverlayProps = {
    hasKnead: boolean;
    trackId: string;
    kneadState: KneadClipState | undefined;
    contour: PitchContour | undefined;
    analysisProgress: number;
    analysisStatus: KneadAnalysisStatus;
    onRetryAnalysis: () => void;
};

export const KneadEditorOverlay = ({
    hasKnead,
    trackId,
    kneadState,
    contour,
    analysisProgress,
    analysisStatus,
    onRetryAnalysis,
}: KneadEditorOverlayProps): ReactElement | null => {
    if (!hasKnead) {
        return (
            <Stack
                align="center"
                justify="center"
                className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm"
            >
                <Mic className="size-8 text-muted-foreground/50 mb-3" />
                <p className="text-sm font-medium mb-1">Pitch Correction Disabled</p>
                <p className="text-xs text-muted-foreground mb-4 max-w-xs text-center">
                    Enable Knead on this track to analyze and edit the pitch of this audio clip in real-time.
                </p>
                <Button
                    onClick={() => {
                        void executeAddDeviceAction(trackId, 'knead');
                    }}
                    variant="default"
                    size="sm"
                >
                    Enable Pitch Editor
                </Button>
            </Stack>
        );
    }
    if (!kneadState || kneadState.blobs.length === 0) {
        // A contour means analysis already ran. If it produced no blobs the
        // clip simply has no qualifying voiced pitch — show a terminal
        // message, not the perpetual "analysing" spinner (which would imply
        // a run that never ends; the analysis effect no longer re-fires once
        // a contour exists).
        if (contour) {
            return (
                <Stack
                    align="center"
                    justify="center"
                    className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
                >
                    <p className="text-xs text-muted-foreground font-medium">No pitch detected in this clip.</p>
                </Stack>
            );
        }
        if (analysisStatus === 'failed') {
            return (
                <Stack
                    align="center"
                    justify="center"
                    gap={3}
                    className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
                >
                    <p className="text-xs text-muted-foreground font-medium">Pitch analysis failed.</p>
                    <Button onClick={onRetryAnalysis} variant="default" size="sm">
                        Try Again
                    </Button>
                </Stack>
            );
        }
        if (analysisStatus === 'no-buffer') {
            return (
                <Stack
                    align="center"
                    justify="center"
                    gap={3}
                    className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
                >
                    <p className="text-xs text-muted-foreground font-medium">
                        No audio buffer available for pitch analysis.
                    </p>
                    <Button onClick={onRetryAnalysis} variant="default" size="sm">
                        Try Again
                    </Button>
                </Stack>
            );
        }
        if (analysisStatus === 'idle') {
            return (
                <Stack
                    align="center"
                    justify="center"
                    gap={3}
                    className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
                >
                    <p className="text-xs text-muted-foreground font-medium">Ready to analyze pitch.</p>
                    <Button onClick={onRetryAnalysis} variant="default" size="sm">
                        Analyze Pitch
                    </Button>
                </Stack>
            );
        }
        return (
            <Stack
                align="center"
                justify="center"
                className="absolute inset-0 z-30 bg-surface-base/80 backdrop-blur-sm animate-in fade-in duration-300"
            >
                <Stack align="center" gap={2} className="mb-4">
                    <div className="size-8 rounded-full border-2 border-primary/20 border-t-primary animate-spin" />
                    <p className="text-xs text-muted-foreground font-medium">Analyzing pitch tracking data...</p>
                    {/* The analyser reports progress through `onProgress`; an
                        indeterminate spinner throws that away and leaves a long
                        take indistinguishable from a hang. */}
                    <Row gap={2}>
                        <div className="w-24 h-1.5 bg-surface-sunken rounded overflow-hidden">
                            <div
                                className="h-full bg-primary transition-all duration-100"
                                style={{ width: `${Math.max(5, analysisProgress * 100)}%` }}
                            />
                        </div>
                        <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
                            {Math.round(analysisProgress * 100)}%
                        </span>
                    </Row>
                </Stack>
            </Stack>
        );
    }
    return null;
};
