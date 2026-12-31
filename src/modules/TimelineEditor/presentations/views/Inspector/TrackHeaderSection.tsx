import { type ReactElement, useState } from 'react';

import { Snowflake, Zap, AlertCircle, RefreshCw } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { RECESSED_SURFACE_CLASS_NAME } from '#/components/daw/recessedSurface';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '#/components/ui/tooltip';
import { cancelFreezeTrack } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { type Track } from '../../../models/TrackViewTypes';
import { MetaText } from '../../components/Inspector/MetaText';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';

type TrackHeaderSectionProps = {
    track: Track;
};

export const TrackHeaderSection = ({ track }: TrackHeaderSectionProps): ReactElement | null => {
    const [editingName, setEditingName] = useState(false);
    const [nameValue, setNameValue] = useState(track.name);

    const isFreezing = track.freezeState.status === 'freezing';
    const isStale = track.freezeState.status === 'stale';

    if (track.kind === 'master') {
        return null; // Master track name and color are fixed; streamline by hiding editing block.
    }

    const commitName = (): void => {
        if (nameValue.trim() && nameValue !== track.name) {
            void executeUserAppAction({
                type: 'renameTrack',
                payload: { trackId: track.id, name: nameValue.trim() },
            });
        }
        setEditingName(false);
    };
    const freezeButtonIcon = (): ReactElement => {
        if (isStale) {
            return <RefreshCw className="size-3" />;
        }
        if (track.frozen) {
            return <Zap className="size-3" />;
        }
        return <Snowflake className="size-3" />;
    };
    const freezeButtonLabel = (): string => {
        if (isStale) {
            return 'Update Freeze';
        }
        if (track.frozen) {
            return 'Unfreeze';
        }
        return 'Freeze';
    };

    const renderFreezeStatus = (): ReactElement => {
        if (isFreezing) {
            return (
                <Stack gap={1.5} className="min-w-32">
                    <Row justify="between">
                        <span className="text-[9px] font-bold text-lit animate-pulse uppercase tracking-wider">
                            Freezing...
                        </span>
                        <span className="text-[10px] text-muted-foreground tabular-nums">
                            {Math.round((track.freezeState.renderProgress ?? 0) * 100)}%
                        </span>
                    </Row>
                    <DawMeterBar
                        value={(track.freezeState.renderProgress ?? 0) * 100}
                        size="sm"
                        fillClassName="bg-lit"
                    />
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
        }
        return (
            <>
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
                        isStale && 'border-state-warning/40 text-state-warning hover:bg-state-warning/10'
                    )}
                    onClick={() => {
                        if (track.frozen && !isStale) {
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
            </>
        );
    };

    const renderFreezeControls = (): ReactElement | null => {
        if (track.kind === 'folder' || track.kind === 'vca') {
            return null;
        }
        return <Row gap={2}>{renderFreezeStatus()}</Row>;
    };

    return (
        <Stack>
            <SurfaceCard className="space-y-3">
                <div>
                    <MetaText className="mb-1 block">Name</MetaText>
                    {editingName ? (
                        <DawCompactInput
                            value={nameValue}
                            onChange={(event) => setNameValue(event.target.value)}
                            onBlur={commitName}
                            onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing) {
                                    return;
                                }
                                if (event.key === 'Enter') {
                                    commitName();
                                }
                            }}
                            autoFocus
                            aria-label={`Track name for ${track.name}`}
                        />
                    ) : (
                        <Button
                            variant="ghost"
                            size="xs"
                            className={cn(
                                'w-full justify-start font-normal h-7 border border-transparent hover:border-border/50',
                                RECESSED_SURFACE_CLASS_NAME,
                                'hover:bg-bg-recess'
                            )}
                            onClick={() => {
                                setEditingName(true);
                                setNameValue(track.name);
                            }}
                            aria-label={`Rename track: ${track.name}`}
                        >
                            {track.name}
                        </Button>
                    )}
                </div>

                <Row justify="between" gap={2}>
                    <Row gap={2}>
                        <MetaText>Kind:</MetaText>
                        <span
                            className={cn(
                                'text-[10px] font-medium text-foreground',
                                track.kind !== 'vca' && 'capitalize'
                            )}
                        >
                            {track.kind === 'vca' ? 'VCA' : track.kind}
                        </span>
                    </Row>

                    {renderFreezeControls()}
                </Row>

                <Stack gap={1.5} className="pt-1">
                    <MetaText className="block">Color</MetaText>
                    <Row align="stretch" wrap gap={1}>
                        {TRACK_COLOR_PRESETS.map((context) => (
                            <Button
                                variant="bare"
                                size="bare"
                                type="button"
                                key={context}
                                className="size-4 rounded border border-border transition-transform hover:scale-125"
                                style={{
                                    backgroundColor: context,
                                    outline: context === track.color ? '2px solid white' : 'none',
                                    outlineOffset: '1px',
                                }}
                                onClick={() => {
                                    void executeUserAppAction({
                                        type: 'setTrackColor',
                                        payload: { trackId: track.id, color: context },
                                    });
                                }}
                                aria-pressed={context === track.color}
                                aria-label={`Set color ${context}`}
                            />
                        ))}
                    </Row>
                </Stack>
            </SurfaceCard>
        </Stack>
    );
};
