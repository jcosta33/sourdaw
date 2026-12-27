import { type ReactElement } from 'react';

import { Plus, Trash2 } from 'lucide-react';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { getAlternativeClips } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Track } from '../../../models/TrackViewTypes';
import { ChoiceCard } from '../../components/Inspector/ChoiceCard';

type TrackAlternativesSectionProps = {
    track: Track;
};

export const TrackAlternativesSection = ({ track }: TrackAlternativesSectionProps): ReactElement => {
    return (
        <div>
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
                {track.alternatives.map((alt) => {
                    const isActive = alt.id === track.activeAlternativeId;
                    return (
                        <ChoiceCard
                            key={alt.id}
                            className="relative flex flex-col justify-center"
                            selection="pick-one"
                            selected={isActive}
                            onClick={() => {
                                if (!isActive) {
                                    void executeUserAppAction({
                                        type: 'switchTrackAlternative',
                                        payload: { trackId: track.id, alternativeId: alt.id },
                                    });
                                }
                            }}
                        >
                            <button
                                type="button"
                                className="absolute inset-0 z-0 cursor-pointer rounded-md outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0"
                                aria-label={`Switch to ${alt.name}`}
                                aria-current={isActive ? 'true' : undefined}
                            />
                            <Row justify="between" className="w-full pointer-events-none">
                                <span className="truncate text-xs font-medium">{alt.name}</span>
                                <Row gap={0.5} shrink={false}>
                                    <DawMicroBadge className="mr-1">
                                        {getAlternativeClips(track, alt).length}c
                                    </DawMicroBadge>
                                    {track.alternatives.length > 1 ? (
                                        <Button
                                            variant="ghost"
                                            size="icon-xs"
                                            className="relative z-10 h-6 w-6 pointer-events-auto"
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                void executeUserAppAction({
                                                    type: 'deleteTrackAlternative',
                                                    payload: { trackId: track.id, alternativeId: alt.id },
                                                });
                                            }}
                                            aria-label={`Delete ${alt.name}`}
                                        >
                                            <Trash2 className="size-3 text-muted-foreground" />
                                        </Button>
                                    ) : null}
                                </Row>
                            </Row>
                        </ChoiceCard>
                    );
                })}
            </div>
        </div>
    );
};
