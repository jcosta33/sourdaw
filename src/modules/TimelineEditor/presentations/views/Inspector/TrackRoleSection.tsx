import { type ReactElement, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import {
    defaultProjectStoreState,
    projectStore,
    readSettledProjectIdentity,
    type ProjectStoreState,
} from '#/modules/Project/stores';
import { getCanonicalTrackRole, getCanonicalTrackRoleOptions, setTrackCanonicalRole } from '#/modules/Project/useCases';

import { type Track } from '../../../models/TrackViewTypes';
import { MetaText } from '../../components/Inspector/MetaText';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';

import { InspectorFoldRow } from './InspectorFoldRow';
import { TrackColorSwatches } from './TrackColorSection';

const SOURCE_LABELS = {
    authored: 'Production brief',
    'name-tags': 'Track name or kind',
    'clip-content': 'Stored clip content',
    unknown: 'No role evidence',
};

type TrackRoleControlProps = {
    track: Track;
    project: ProjectStoreState;
    notesByClipId: typeof defaultMidiStoreState.notesByClipId;
};

const TrackRoleControl = ({ track, project, notesByClipId }: TrackRoleControlProps): ReactElement => {
    const [pending, setPending] = useState(false);
    const [errorMessage, setError] = useState<string | null>(null);
    const role = getCanonicalTrackRole({
        track,
        trackRoles: project.productionBrief.trackRoles,
        notesByClipId,
    });
    const authored = role.source === 'authored';
    let value = '';
    if (authored) {
        value = role.evidence === 'authored-role' ? role.role : 'legacy';
    }

    const changeRole = async (next: string): Promise<void> => {
        setPending(true);
        setError(null);
        try {
            await setTrackCanonicalRole({
                trackId: track.id,
                role: next || null,
                expectedRevision: project.productionBrief.revision,
            });
        } catch (error) {
            setError(error instanceof Error ? error.message : 'Could not update the track role.');
        } finally {
            setPending(false);
        }
    };

    // The master's colour is fixed, so its row holds the role alone.
    const hasColor = track.kind !== 'master';
    let rowValue: string = role.role;
    if (!authored && role.role === 'unknown') {
        rowValue = 'Automatic';
    }

    return (
        <InspectorFoldRow
            name={hasColor ? 'Role and Color' : 'Role'}
            value={rowValue}
            needsAttention={errorMessage !== null}
        >
            <DawHeaderBand compact placement="inPanel" title="Track Role" />
            <SurfaceCard>
                <DawCompactSelect
                    aria-label="Track role"
                    value={value}
                    disabled={pending}
                    onChange={(event) => void changeRole(event.target.value)}
                >
                    <option value="">Automatic</option>
                    {value === 'legacy' ? (
                        <option value="legacy" disabled>
                            Saved role needs review
                        </option>
                    ) : null}
                    {getCanonicalTrackRoleOptions().map((option) => (
                        <option key={option} value={option}>
                            {option}
                        </option>
                    ))}
                </DawCompactSelect>
                <p className="mt-1 text-[10px] text-muted-foreground">
                    {role.role} · {SOURCE_LABELS[role.source]}
                </p>
                {errorMessage ? (
                    <p role="alert" className="text-[10px] text-destructive">
                        {errorMessage}
                    </p>
                ) : null}
            </SurfaceCard>
            {hasColor ? (
                <Stack gap={1.5} className="mt-3">
                    <MetaText>Color</MetaText>
                    <TrackColorSwatches track={track} />
                </Stack>
            ) : null}
        </InspectorFoldRow>
    );
};

export const TrackRoleSection = ({ track }: { track: Track }): ReactElement => {
    const project = useStore(projectStore, defaultProjectStoreState);
    const midi = useStore(midiStore, defaultMidiStoreState);
    const projectIdentity = readSettledProjectIdentity(project);

    return (
        <TrackRoleControl
            key={projectIdentity?.projectId}
            track={track}
            project={project}
            notesByClipId={midi.notesByClipId}
        />
    );
};
