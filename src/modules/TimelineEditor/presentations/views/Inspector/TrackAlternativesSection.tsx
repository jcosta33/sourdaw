import { type ReactElement } from 'react';

import { Plus, Trash2 } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { getAlternativeClips } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Track, type TrackAlternative } from '../../../models/TrackViewTypes';
import { ChoiceCard } from '../../components/Inspector/ChoiceCard';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackAlternativesSectionProps = {
    track: Track;
};

type TrackAlternativeCardProps = {
    track: Track;
    alternative: TrackAlternative;
};

const TrackAlternativeCard = ({ track, alternative }: TrackAlternativeCardProps): ReactElement => {
    const isActive = alternative.id === track.activeAlternativeId;

    return (
        <ChoiceCard
            className="relative flex flex-col justify-center"
            selection="pick-one"
            selected={isActive}
            onClick={() => {
                if (!isActive) {
                    void executeUserAppAction({
                        type: 'switchTrackAlternative',
                        payload: { trackId: track.id, alternativeId: alternative.id },
                    });
                }
            }}
        >
            <button
                type="button"
                className="absolute inset-0 z-0 cursor-pointer rounded-md outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0"
                aria-label={`Switch to ${alternative.name}`}
                aria-current={isActive ? 'true' : undefined}
            />
            <Row justify="between" className="w-full pointer-events-none">
                <span className="truncate text-xs font-medium">{alternative.name}</span>
                <Row gap={0.5} shrink={false}>
                    <DawMicroBadge>{getAlternativeClips(track, alternative).length}c</DawMicroBadge>
                    {track.alternatives.length > 1 ? (
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            className="relative z-10 -mr-1.5 h-6 w-6 pointer-events-auto"
                            onClick={(event) => {
                                event.stopPropagation();
                                void executeUserAppAction({
                                    type: 'deleteTrackAlternative',
                                    payload: { trackId: track.id, alternativeId: alternative.id },
                                });
                            }}
                            aria-label={`Delete ${alternative.name}`}
                        >
                            <Trash2 className="size-3 text-muted-foreground" />
                        </Button>
                    ) : null}
                </Row>
            </Row>
        </ChoiceCard>
    );
};

export const TrackAlternativesSection = ({ track }: TrackAlternativesSectionProps): ReactElement => {
    return (
        <InspectorFoldRow name="Alternatives" value={String(track.alternatives.length)}>
            <DawHeaderBand
                compact
                placement="inPanel"
                title="Alternatives"
                actions={
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => {
                                    const name = `Alt ${track.alternatives.length + 1}`;
                                    void executeUserAppAction({
                                        type: 'createTrackAlternative',
                                        payload: { trackId: track.id, name, duplicateActive: false },
                                    });
                                }}
                                aria-label="Create new alternative"
                            >
                                <Plus className="size-3" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top">New empty alternative</TooltipContent>
                    </Tooltip>
                }
            />
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                {track.alternatives.map((alt) => (
                    <TrackAlternativeCard key={alt.id} track={track} alternative={alt} />
                ))}
            </div>
        </InspectorFoldRow>
    );
};
