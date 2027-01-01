import { type ReactElement } from 'react';

import { RoutingGraph } from '#/modules/Routing/presentations/views';

import { type Track } from '../../../models/TrackViewTypes';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';
import { useTracks } from '../../hooks/useTracks';

import { InspectorFoldRow } from './InspectorFoldRow';
import { deriveTrackRouting } from './TrackRoutingSection';

type SignalFlowSectionProps = {
    track: Track;
    expanded: boolean;
    onExpandedChange: (expanded: boolean) => void;
};

export const SignalFlowSection = ({ track, expanded, onExpandedChange }: SignalFlowSectionProps): ReactElement => {
    const { tracks } = useTracks();

    return (
        <InspectorFoldRow
            name="Signal Flow"
            value={`to ${deriveTrackRouting(track, tracks).outputLabel}`}
            disclosure={{ expanded, onExpandedChange }}
        >
            <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                <SurfaceCard>
                    <div className="rounded bg-surface-overlay p-1">
                        <RoutingGraph />
                    </div>
                </SurfaceCard>
            </div>
        </InspectorFoldRow>
    );
};
