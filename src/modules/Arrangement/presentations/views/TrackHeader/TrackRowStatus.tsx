import { type ReactElement } from 'react';

import { AlertCircle, Snowflake } from 'lucide-react';

import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { type Track } from '../../../models/Track';

export function getFreezeErrorContent(track: Track): ReactElement | null {
    const freezeErrorMessage =
        track.freezeState.status === 'error' ? track.freezeState.errorMessage || 'Freeze failed. Try again.' : null;
    return freezeErrorMessage ? (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`Freeze error: ${freezeErrorMessage}`}
                    data-testid="track-freeze-error-badge"
                    data-freeze-error
                    className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-state-danger outline-none focus-visible:ring-1 focus-visible:ring-state-danger"
                    onClick={(event) => event.stopPropagation()}
                >
                    <AlertCircle className="size-3" aria-hidden="true" />
                </Button>
            </TooltipTrigger>
            <TooltipContent>{freezeErrorMessage}</TooltipContent>
        </Tooltip>
    ) : null;
}

/** What the row says about its freeze: the failure, the render in progress, or the frozen take. */
export const FreezeStatus = ({
    track,
    freezeErrorContent,
}: {
    track: Track;
    freezeErrorContent: ReactElement | null;
}): ReactElement | null => {
    if (freezeErrorContent) {
        return freezeErrorContent;
    }

    if (track.freezeState.status === 'freezing') {
        return (
            <Stack gap={1} className="w-16 shrink-0" data-testid="track-freezing-badge">
                <span className="text-[8px] font-bold text-lit animate-pulse">FREEZING</span>
                <DawMeterBar value={(track.freezeState.renderProgress ?? 0) * 100} size="sm" fillClassName="bg-lit" />
            </Stack>
        );
    }

    if (!track.frozen) {
        return null;
    }

    return (
        <span className="flex shrink-0 items-center gap-1" data-testid="track-frozen-badge">
            <span role="img" aria-label="Frozen" title="Frozen" className="flex">
                <Snowflake className="size-3 text-[var(--color-accent-cyan)]" aria-hidden="true" />
            </span>
            {track.freezeState.status === 'stale' ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <span role="img" aria-label="Freeze out of date" className="flex">
                            <AlertCircle className="size-3 text-state-warning" aria-hidden="true" />
                        </span>
                    </TooltipTrigger>
                    <TooltipContent>Track content has changed since freezing. Update required.</TooltipContent>
                </Tooltip>
            ) : null}
        </span>
    );
};
