import { type ReactElement } from 'react';

import { type Track } from '../../../../models/TrackViewTypes';
import { DeviceChainSection } from '../DeviceChainSection';
import { IOSection } from '../IOSection';
import { MidiFxSection } from '../MidiFxSection';
import { SendsSection } from '../SendsSection';

type ChannelStripSectionsProps = {
    track: Track;
    inserts: boolean;
    sends: boolean;
    routing: boolean;
};

/** The sections the view switches show in the column beside a strip. */
export const ChannelStripSections = ({ track, inserts, sends, routing }: ChannelStripSectionsProps): ReactElement => (
    <>
        {inserts ? (
            <>
                <MidiFxSection track={track} />
                <DeviceChainSection track={track} />
            </>
        ) : null}
        {sends ? <SendsSection track={track} /> : null}
        {routing ? (
            // At the foot of the column, so the output list has room to open upwards inside it.
            <div className="mt-auto">
                <IOSection track={track} />
            </div>
        ) : null}
    </>
);
