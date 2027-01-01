import { type ReactElement, useState } from 'react';

import { Snowflake, Zap, AlertCircle, RefreshCw } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '#/components/ui/tooltip';
import { getTrackEligibility } from '#/modules/Arrangement/stores';
import { cancelFreezeTrack } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';

import { type Track } from '../../../models/TrackViewTypes';
import { InspectorTitleRow } from '../../components/Inspector/InspectorTitleRow';
import { MetaText } from '../../components/Inspector/MetaText';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';
import { TITLE_BUTTON_CLASS_NAME, TITLE_FIELD_CLASS_NAME } from '../../components/Inspector/titleControlClassNames';
import { useTitleRenameFocus } from '../../hooks/useTitleRenameFocus';

type TrackHeaderSectionProps = {
    track: Track;
};

/** The kind written beside a track's name. Audio, MIDI and master tracks carry none. */
const TRACK_KIND_LABELS: Record<Track['kind'], string | undefined> = {
    audio: undefined,
    midi: undefined,
    master: undefined,
    bus: 'Bus',
    vca: 'VCA',
    folder: 'Folder',
};

export const TrackHeaderSection = ({ track }: TrackHeaderSectionProps): ReactElement => {
    const [editingName, setEditingName] = useState(false);
    const [nameValue, setNameValue] = useState(track.name);
    const { titleRef, noteOpening, noteKeyClose, ignoreRepeatedEnter } = useTitleRenameFocus(editingName);

    const isFreezing = track.freezeState.status === 'freezing';
    const isStale = track.freezeState.status === 'stale';
    const acceptsFreeze = getTrackEligibility(track.kind).acceptsFreeze;
    const canUpdateFreeze = isStale && acceptsFreeze;

    // The master's name and colour are fixed, so it has a title, a neutral strip and nothing to edit.
    if (track.kind === 'master') {
        return <InspectorTitleRow title={<span className="block truncate">{track.name}</span>} />;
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
            </>
        );
    };

    const renderFreezeControls = (): ReactElement | null => {
        if (track.kind === 'folder' || track.kind === 'vca') {
            return null;
        }
        if (!acceptsFreeze && !track.frozen && !isFreezing) {
            return null;
        }
        return (
            <Row gap={2} className="ml-auto">
                {renderFreezeStatus()}
            </Row>
        );
    };

    const renderName = (): ReactElement => {
        if (editingName) {
            return (
                <DawCompactInput
                    value={nameValue}
                    onChange={(event) => setNameValue(event.target.value)}
                    onBlur={commitName}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                            return;
                        }
                        if (event.key === 'Enter') {
                            // The same press would otherwise click the title that takes focus.
                            event.preventDefault();
                            noteKeyClose();
                            commitName();
                        }
                        if (event.key === 'Escape') {
                            noteKeyClose();
                            setEditingName(false);
                        }
                    }}
                    size="micro"
                    className={TITLE_FIELD_CLASS_NAME}
                    aria-label={`Track name for ${track.name}`}
                    autoFocus
                />
            );
        }
        return (
            <Button
                ref={titleRef}
                variant="bare"
                size="bare"
                className={TITLE_BUTTON_CLASS_NAME}
                onKeyDown={ignoreRepeatedEnter}
                onClick={(event) => {
                    noteOpening(event);
                    setEditingName(true);
                    setNameValue(track.name);
                }}
                aria-label={`Rename track: ${track.name}`}
            >
                <span className="truncate">{track.name}</span>
            </Button>
        );
    };

    const freezeControls = renderFreezeControls();

    return (
        <Stack className="gap-4.5">
            <InspectorTitleRow
                title={renderName()}
                headingName={track.name}
                kind={TRACK_KIND_LABELS[track.kind]}
                color={track.color}
            />

            <SurfaceCard>
                <Stack gap={1.5}>
                    {/* Freeze shares the label's line, and takes its own when the panel is too narrow. */}
                    <Row gap={2} wrap>
                        <MetaText>Color</MetaText>
                        {freezeControls}
                    </Row>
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
