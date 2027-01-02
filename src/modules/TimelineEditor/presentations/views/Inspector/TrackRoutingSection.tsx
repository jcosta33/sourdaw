import { type ReactElement } from 'react';

import { DawReadoutRow } from '#/components/daw/DawReadoutRow';

import { type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackRoutingSectionProps = {
    track: Track;
};

type TrackRouting = {
    outputLabel: string;
    inputNames: string[];
};

const MASTER_OUTPUT_ID = 'master';
const HARDWARE_OUTPUT_ID = 'hw_out';

const resolveOutputLabel = (outputId: string, tracks: Track[]): string => {
    if (outputId === MASTER_OUTPUT_ID) {
        return 'Master';
    }
    if (outputId === HARDWARE_OUTPUT_ID) {
        return 'Hardware output';
    }
    return tracks.find((candidate) => candidate.id === outputId)?.name ?? 'Unknown destination';
};

const listInputNames = (track: Track, tracks: Track[]): string[] => {
    if (track.kind !== 'master' && track.kind !== 'bus') {
        return [];
    }
    const receivesId = track.kind === 'master' ? MASTER_OUTPUT_ID : track.id;
    return tracks
        .filter((candidate) => candidate.id !== track.id && candidate.outputId === receivesId)
        .map((candidate) => candidate.name);
};

export const deriveTrackRouting = (track: Track, tracks: Track[]): TrackRouting => ({
    outputLabel: resolveOutputLabel(track.outputId, tracks),
    inputNames: listInputNames(track, tracks),
});

export const TrackRoutingSection = ({ track }: TrackRoutingSectionProps): ReactElement => {
    const { tracks } = useTracks();
    const { outputLabel, inputNames } = deriveTrackRouting(track, tracks);
    const isBus = track.kind === 'bus';
    const rowName = isBus ? 'Output' : 'Inputs and Output';
    const rowValue = isBus ? outputLabel : [...inputNames, outputLabel].join(', ');

    return (
        <InspectorFoldRow name={rowName} value={rowValue}>
            <div className="flex flex-col gap-1">
                <DawReadoutRow label="Output" value={outputLabel} />
                {inputNames.length > 0 ? (
                    <DawReadoutRow label={inputNames.length === 1 ? 'Input' : 'Inputs'} value={inputNames.join(', ')} />
                ) : null}
            </div>
        </InspectorFoldRow>
    );
};
