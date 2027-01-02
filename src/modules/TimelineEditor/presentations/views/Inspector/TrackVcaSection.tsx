import { type ReactElement } from 'react';

import { Plus, X } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { trackStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';

import { type Track } from '../../../models/TrackViewTypes';

import { claimRemoveKey } from './claimRemoveKey';
import { InspectorFoldRow } from './InspectorFoldRow';

type TrackVcaSectionProps = {
    track: Track;
};

const EMPTY_TRACKS: readonly Track[] = [];

const VcaMembersSection = ({ assignedTracks }: { assignedTracks: readonly Track[] }): ReactElement => (
    <div data-testid="vca-members-section" className="flex flex-col gap-0.5">
        <h2 className="mb-1 text-xs leading-4 text-text-secondary">Moves together</h2>
        {assignedTracks.length === 0 ? (
            <p className="text-xs leading-4 text-text-tertiary">No tracks assigned to this VCA.</p>
        ) : (
            <ul aria-label="Assigned tracks" className="flex flex-col gap-0.5">
                {assignedTracks.map((member) => (
                    <li key={member.id} className="flex min-h-6.5 items-center gap-2">
                        <span className="min-w-0 flex-1 truncate text-xs leading-4 text-text-primary">
                            {member.name}
                        </span>
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            className="-mr-[5px] grid h-6.5 w-6 shrink-0 place-items-center rounded text-text-tertiary hover:text-text-primary focus-visible:ring-1 focus-visible:ring-border-focus"
                            aria-label={`Remove ${member.name}`}
                            onKeyDown={claimRemoveKey}
                            onClick={() => assignTrackToVca(member, '')}
                        >
                            <X className="size-3.5" />
                        </Button>
                    </li>
                ))}
            </ul>
        )}
    </div>
);

function createAndAssignVcaTrack(track: Track, existingVcaCount: number): void {
    const projectIdentity = captureProjectIdentity();
    const vcaTrackId = `track-${crypto.randomUUID()}`;
    const name = `VCA ${existingVcaCount + 1}`;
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
}

function assignTrackToVca(track: Track, vcaTrackId: string): void {
    const projectIdentity = captureProjectIdentity();
    void executeUserAppAction(
        {
            type: 'setTrackVca',
            payload: {
                trackId: track.id,
                vcaTrackId: vcaTrackId || null,
                expectedVcaTrackId: track.vcaGroupId ?? null,
            },
        },
        {
            shouldExecute: () => captureProjectIdentity() === projectIdentity,
        }
    );
}

export const TrackVcaSection = ({ track }: TrackVcaSectionProps): ReactElement | null => {
    const tracks = useStoreSelector(trackStore, (state) => state?.tracks ?? EMPTY_TRACKS);

    if (track.kind === 'master') {
        return null;
    }

    if (track.kind === 'vca') {
        const assignedTracks = tracks.filter((candidate) => candidate.vcaGroupId === track.id);
        return <VcaMembersSection assignedTracks={assignedTracks} />;
    }

    const vcaTracks = tracks.filter((candidate) => candidate.kind === 'vca');

    return (
        <InspectorFoldRow name="VCA group" value={vcaTracks.find((vca) => vca.id === track.vcaGroupId)?.name ?? 'None'}>
            <Row gap={1.5} align="center">
                <DawCompactSelect
                    className="flex-1"
                    value={track.vcaGroupId ?? ''}
                    onChange={(event) => assignTrackToVca(track, event.target.value)}
                    aria-label="VCA track"
                >
                    <option value="">None</option>
                    {vcaTracks.map((vca) => (
                        <option key={vca.id} value={vca.id}>
                            {vca.name}
                        </option>
                    ))}
                </DawCompactSelect>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            onClick={() => createAndAssignVcaTrack(track, vcaTracks.length)}
                            aria-label="Create VCA track"
                        >
                            <Plus className="size-3" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">Create new VCA track with this track</TooltipContent>
                </Tooltip>
            </Row>
        </InspectorFoldRow>
    );
};
