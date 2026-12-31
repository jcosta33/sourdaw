import { type ReactElement } from 'react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { Row } from '#/components/layout';
import { compileSendLevelAction } from '#/modules/Arrangement/useCases';

import { useTracks } from '../hooks/useTracks';

import { type BuildConnectSend } from './busBars/describeCrossing';
import { RoutingBusBars } from './busBars/RoutingBusBars';

// There is no mixer send-creation default, so a crossing routes at full level and leaves level tuning
// to the mixer.
const NEW_SEND_LEVEL = 1;

const buildConnectSend: BuildConnectSend = (sourceId, busId, send) =>
    compileSendLevelAction(sourceId, busId, NEW_SEND_LEVEL, send);

/**
 * The project's routing as the bus bars of a mixing desk: tracks run down to their outputs, a send is a
 * block where a track crosses a bus, and everything ends on Master.
 */
export const RoutingMatrix = (): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();

    return (
        <section aria-label="Routing matrix" className="h-full p-1.5">
            <div className="relative h-full">
                {tracks.length === 0 ? (
                    <Row justify="center" className="h-full overflow-hidden rounded-sm bg-routing-floor p-4">
                        <div className="max-w-xs">
                            <DawEmptyState
                                title="No routing to display"
                                description="Add tracks or buses to inspect the project signal graph."
                            />
                        </div>
                    </Row>
                ) : (
                    <RoutingBusBars
                        tracks={tracks}
                        selectedTrackId={selectedTrackId}
                        buildConnectSend={buildConnectSend}
                    />
                )}
                {/* Drawn over the content, where a scroller's own shadow would lie under the pinned names. */}
                <span
                    aria-hidden="true"
                    data-recess-edge=""
                    className="pointer-events-none absolute inset-0 z-30 rounded-sm shadow-(--shadow-recess)"
                />
            </div>
        </section>
    );
};
