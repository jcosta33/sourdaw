/**
 * The chord row of the timeline header: the lane while the row shows, and what has to outlive the lane,
 * which leaves when its last chord goes with no clips following.
 */

import { type ReactElement } from 'react';

import { StatusAnnouncement } from '#/components/daw/StatusAnnouncement';
import { useAnnouncement } from '#/components/daw/useAnnouncement';

import { ChordTrackLane } from './ChordTrackLane';

type ChordTrackRowProps = {
    hasChords: boolean;
    pixelsPerBeat: number;
    scrollX: number;
    viewportWidth: number;
    /** A key removed or switched off what kept the row, and the lane that held the focus is going. */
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
    const handleRowGone = (byKey: boolean, removalText?: string): void => {
        if (removalText !== undefined) {
            announce(removalText);
        }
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
                    onRowGone={handleRowGone}
                    onFocusLost={onRemovedByKey}
                />
            ) : null}
            <StatusAnnouncement announcement={announcement} />
        </>
    );
};
