import { type ReactElement } from 'react';

import { RoutingGraph } from '#/modules/Routing/presentations/views';
import { formatGainDb } from '#/utils/audioLevelLaw';

import { type Track } from '../../../models/TrackViewTypes';
import { useTracks } from '../../hooks/useTracks';

import { type BusIncomingNode, BusSignalFlowDiagram } from './BusSignalFlowDiagram';
import { InspectorFoldRow } from './InspectorFoldRow';
import { deriveTrackRouting } from './TrackRoutingSection';

type SignalFlowSectionProps = {
    track: Track;
    expanded: boolean;
    onExpandedChange: (expanded: boolean) => void;
};

function buildBusIncoming(track: Track, tracks: readonly Track[]): BusIncomingNode[] {
    const incoming: BusIncomingNode[] = [];
    for (const candidate of tracks) {
        if (candidate.id === track.id) {
            continue;
        }
        const send = candidate.sends.find((entry) => entry.busId === track.id);
        if (send) {
            incoming.push({
                id: candidate.id,
                name: candidate.name,
                color: candidate.color,
                levelLabel: `${formatGainDb(send.level)} dB`,
            });
        } else if (candidate.outputId === track.id) {
            incoming.push({
                id: candidate.id,
                name: candidate.name,
                color: candidate.color,
                levelLabel: 'Direct',
            });
        }
    }
    return incoming;
}

function describeBusFlowValue(incomingCount: number, outputLabel: string): string {
    if (incomingCount === 0) {
        return `to ${outputLabel}`;
    }
    return incomingCount === 1 ? '1 track in' : `${incomingCount} tracks in`;
}

export const SignalFlowSection = ({ track, expanded, onExpandedChange }: SignalFlowSectionProps): ReactElement => {
    const { tracks } = useTracks();
    const { outputLabel } = deriveTrackRouting(track, tracks);

    if (track.kind === 'bus') {
        const incoming = buildBusIncoming(track, tracks);
        const outputTrack = tracks.find((candidate) => {
            if (track.outputId === 'master') {
                return candidate.kind === 'master';
            }
            return candidate.id === track.outputId;
        });

        return (
            <InspectorFoldRow
                name="Signal Flow"
                value={describeBusFlowValue(incoming.length, outputLabel)}
                disclosure={{ expanded, onExpandedChange }}
            >
                <BusSignalFlowDiagram
                    track={track}
                    incoming={incoming}
                    outputLabel={outputLabel}
                    outputTrack={outputTrack}
                />
            </InspectorFoldRow>
        );
    }

    return (
        <InspectorFoldRow name="Signal Flow" value={`to ${outputLabel}`} disclosure={{ expanded, onExpandedChange }}>
            <div className="rounded bg-surface-overlay p-1">
                <RoutingGraph />
            </div>
        </InspectorFoldRow>
    );
};
