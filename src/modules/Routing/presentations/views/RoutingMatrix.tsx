import { type ReactElement } from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Row } from '#/components/layout';

import { useTracks } from '../hooks/useTracks';

import { RoutingBusBars } from './busBars/RoutingBusBars';

/**
 * The project's routing as the bus bars of a mixing desk: tracks run down to their outputs, a send is a
 * block where a track crosses a bus, and everything ends on Master.
 */
export const RoutingMatrix = (): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();

    return (
        <section aria-label="Routing matrix" className="h-full overflow-hidden rounded-sm daw-recess bg-routing-floor">
            {tracks.length === 0 ? (
                <Row justify="center" className="h-full p-4">
                    <div className="max-w-xs">
                        <DawEmptyState
                            title="No routing to display"
                            description="Add tracks or buses to inspect the project signal graph."
                        />
                    </div>
                </Row>
            ) : (
                <RoutingBusBars tracks={tracks} selectedTrackId={selectedTrackId} />
            )}
        </section>
    );
};
