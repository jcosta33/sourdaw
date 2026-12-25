/**
 * The chord row of the timeline header: the lane while the row shows, and what has to outlive the lane,
 * which leaves when its last chord goes with no clips following.
 */

import { type ReactElement } from 'react';

import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { useAnnouncement } from '#/utils/UI/useAnnouncement';

import { ChordTrackLane } from './ChordTrackLane';

type ChordTrackRowProps = {
    hasChords: boolean;
    pixelsPerBeat: number;
    scrollX: number;
    viewportWidth: number;
    /** A key removed what kept the row, and the lane that held the focus is going. */
    onRemovedByKey: () => void;
};

export const ChordTrackRow = ({
    hasChords,
    pixelsPerBeat,
    scrollX,
    viewportWidth,
    onRemovedByKey,
}: ChordTrackRowProps): ReactElement => {
    const { announcement, announce } = useAnnouncement();
    const handleLastRemoved = (text: string, byKey: boolean): void => {
        announce(text);
        if (byKey) {
            onRemovedByKey();
        }
    };

    return (
        <>
            {hasChords ? (
                <ChordTrackLane
                    pixelsPerBeat={pixelsPerBeat}
                    scrollX={scrollX}
                    viewportWidth={viewportWidth}
                    onLastRemoved={handleLastRemoved}
                />
            ) : null}
            <StatusAnnouncement announcement={announcement} />
        </>
    );
};
