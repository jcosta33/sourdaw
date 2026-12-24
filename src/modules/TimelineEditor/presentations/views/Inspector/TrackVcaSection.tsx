import { type ReactElement } from 'react';

import { Plus } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { type Track } from '../../../models/TrackViewTypes';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';

type TrackVcaSectionProps = {
    track: Track;
};

const EMPTY_TRACKS: readonly Track[] = [];

export const TrackVcaSection = ({ track }: TrackVcaSectionProps): ReactElement | null => {
    const tracks = useStoreSelector(trackStore, (state) => state?.tracks ?? EMPTY_TRACKS);

    if (track.kind === 'master') {
        return null;
    }

    if (track.kind === 'vca') {
        const assignedTracks = tracks.filter((candidate) => candidate.vcaGroupId === track.id);
        return (
            <div data-testid="vca-members-section">
                <DawHeaderBand compact className="mb-2 rounded-sm" title="Assigned Tracks" />
                <SurfaceCard>
                    {assignedTracks.length === 0 ? (
                        <span className="text-[10px] text-muted-foreground">No tracks assigned to this VCA.</span>
                    ) : (
                        <ul role="list" aria-label="Assigned tracks" className="space-y-1">
                            {assignedTracks.map((member) => (
                                <li
                                    key={member.id}
                                    className="flex items-center gap-2 text-[11px] text-foreground"
                                >
                                    <span
                                        className="size-2 shrink-0 rounded-full"
                                        style={{ backgroundColor: member.color }}
                                        aria-hidden="true"
                                    />
                                    <span className="truncate">{member.name}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                </SurfaceCard>
            </div>
        );
    }

    const vcaTracks = tracks.filter((candidate) => candidate.kind === 'vca');

    return (
        <div>
            <DawHeaderBand
                compact
                className="mb-2 rounded-sm"
                title="VCA Track"
                actions={
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                onClick={() => {
                                    const projectIdentity = captureProjectIdentity();
                                    const vcaTrackId = `track-${crypto.randomUUID()}`;
                                    const name = `VCA ${vcaTracks.length + 1}`;
                                    void executeUserAppActionBatch(
                                        [
                                            {
                                                type: 'addTrack',
                                                payload: { id: vcaTrackId, name, kind: 'vca', select: false },
                                            },
                                            {
                                                type: 'setTrackVca',
                                                payload: {
                                                    trackId: track.id,
                                                    vcaTrackId,
                                                    expectedVcaTrackId: track.vcaGroupId ?? null,
                                                },
                                            },
                                        ],
                                        {
                                            groupLabel: `Create ${name} and assign track`,
                                            shouldExecute: () => captureProjectIdentity() === projectIdentity,
                                        }
                                    );
                                }}
                                aria-label="Create VCA track"
                            >
                                <Plus className="size-3" />
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent side="top">Create new VCA track with this track</TooltipContent>
                    </Tooltip>
                }
            />
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                <SurfaceCard>
                    <Row gap={2}>
                        <DawCompactSelect
                            className="flex-1 border-border"
                            value={track.vcaGroupId ?? ''}
                            onChange={(event) => {
                                const projectIdentity = captureProjectIdentity();
                                const val = event.target.value;
                                void executeUserAppAction(
                                    {
                                        type: 'setTrackVca',
                                        payload: {
                                            trackId: track.id,
                                            vcaTrackId: val || null,
                                            expectedVcaTrackId: track.vcaGroupId ?? null,
                                        },
                                    },
                                    {
                                        shouldExecute: () => captureProjectIdentity() === projectIdentity,
                                    }
                                );
                            }}
                            aria-label="VCA track"
                        >
                            <option value="">None</option>
                            {vcaTracks.map((vca) => (
                                <option key={vca.id} value={vca.id}>
                                    {vca.name}
                                </option>
                            ))}
                        </DawCompactSelect>
                    </Row>
                </SurfaceCard>
            </div>
        </div>
    );
};
