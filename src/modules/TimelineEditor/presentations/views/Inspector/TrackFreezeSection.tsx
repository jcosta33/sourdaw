import { type ReactElement } from 'react';

import { Snowflake, Zap, AlertCircle, RefreshCw } from 'lucide-react';

import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '#/components/ui/tooltip';
import { getTrackEligibility } from '#/modules/Arrangement/stores';
import { cancelFreezeTrack } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackFreezeSectionProps = {
    track: Track;
};

function freezePercent(track: Track): number {
    return Math.round((track.freezeState.renderProgress ?? 0) * 100);
}

function describeFreeze(track: Track): string {
    if (track.freezeState.status === 'freezing') {
        return `${freezePercent(track)}%`;
    }
    if (track.freezeState.status === 'stale') {
        return 'Stale';
    }
    return track.frozen ? 'Frozen' : 'Live';
}

const FreezeProgress = ({ track }: TrackFreezeSectionProps): ReactElement => (
    <Stack gap={1.5} className="min-w-32">
        <Row justify="between">
            <span className="text-[9px] font-bold text-lit animate-pulse uppercase tracking-wider">Freezing...</span>
            <span className="text-[10px] text-muted-foreground tabular-nums">{freezePercent(track)}%</span>
        </Row>
        <DawMeterBar value={(track.freezeState.renderProgress ?? 0) * 100} size="sm" fillClassName="bg-lit" />
        <Button
            variant="ghost"
            size="xs"
            className="h-5 text-[9px] hover:bg-destructive/10 hover:text-destructive"
            onClick={() => cancelFreezeTrack(track.id)}
        >
            Cancel
        </Button>
    </Stack>
);

const FreezeKey = ({ track }: TrackFreezeSectionProps): ReactElement => {
    const isStale = track.freezeState.status === 'stale';
    const acceptsFreeze = getTrackEligibility(track.kind).acceptsFreeze;
    const canUpdateFreeze = isStale && acceptsFreeze;

    const freezeButtonIcon = (): ReactElement => {
        if (canUpdateFreeze) {
            return <RefreshCw className="size-3" />;
        }
        if (track.frozen) {
            return <Zap className="size-3" />;
        }
        return <Snowflake className="size-3" />;
    };
    const freezeButtonLabel = (): string => {
        if (canUpdateFreeze) {
            return 'Update Freeze';
        }
        if (track.frozen) {
            return 'Unfreeze';
        }
        return 'Freeze';
    };

    return (
        <Row gap={2} justify="end">
            {isStale ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Row
                            gap={1}
                            className="px-1.5 py-0.5 rounded bg-state-warning/(--label-tint-share) border border-state-warning/30 text-state-warning cursor-help"
                        >
                            <AlertCircle className="size-3" />
                            <span className="text-[10px] font-bold uppercase tracking-tight">Stale</span>
                        </Row>
                    </TooltipTrigger>
                    <TooltipContent>Content has changed since freeze. Update required.</TooltipContent>
                </Tooltip>
            ) : null}
            <Button
                variant={track.frozen || isStale ? 'default' : 'ghost'}
                size="xs"
                className={cn(
                    'h-6 gap-1.5 px-2',
                    !track.frozen && !isStale && '-mr-2',
                    isStale && 'border-state-warning/40 text-state-warning hover:bg-state-warning/10'
                )}
                onClick={() => {
                    if (track.frozen && !canUpdateFreeze) {
                        void executeUserAppAction({
                            type: 'unfreezeTrack',
                            payload: { trackId: track.id },
                        });
                    } else {
                        void executeUserAppAction({
                            type: 'freezeTrack',
                            payload: { trackId: track.id },
                        });
                    }
                }}
                aria-pressed={track.frozen || isStale}
            >
                {freezeButtonIcon()}
                <span className="font-medium">{freezeButtonLabel()}</span>
            </Button>
        </Row>
    );
};

export const TrackFreezeSection = ({ track }: TrackFreezeSectionProps): ReactElement | null => {
    const isFreezing = track.freezeState.status === 'freezing';
    const acceptsFreeze = getTrackEligibility(track.kind).acceptsFreeze;

    if (track.kind === 'master' || track.kind === 'folder' || track.kind === 'vca') {
        return null;
    }

    if (!acceptsFreeze && !track.frozen && !isFreezing) {
        return null;
    }

    return (
        <InspectorFoldRow name="Freeze" value={describeFreeze(track)} needsAttention={isFreezing}>
            {isFreezing ? <FreezeProgress track={track} /> : <FreezeKey track={track} />}
        </InspectorFoldRow>
    );
};
