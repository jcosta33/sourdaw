/** The band's name line: "Master" over the master's display, or "Tracks", with the freeze warning. */

import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { MasterFreezeAlert } from './MasterFreezeAlert';

/** The lowest band whose name stands at its top, over the bars; in a lower one it is centred. */
const NAME_AT_TOP_HEIGHT = 40;

type TrackListBandNameProps = {
    hasMaster: boolean;
    isMasterSelected: boolean;
    /** The band's height. */
    height: number;
    /** Hides the title while the options key that lies over it shows. */
    titleClassName: string;
    onFocusLost: () => void;
};

export const TrackListBandName = ({
    hasMaster,
    isMasterSelected,
    height,
    titleClassName,
    onFocusLost,
}: TrackListBandNameProps): ReactElement => {
    const isNameAtTop = hasMaster && height >= NAME_AT_TOP_HEIGHT;

    return (
        <Row
            gap={2}
            className={cn(
                'mr-auto @max-[188px]/track-band:gap-1',
                // The height of the name's line, so that the warning beside it stays on that line.
                isNameAtTop && 'mt-[7px] h-[17px] self-start'
            )}
        >
            {/* Narrow, the title keeps the width of the options key that lies over it, so
                that key never reaches the alert. While the key shows, the title is not drawn. */}
            <strong
                // The master's key carries the name.
                aria-hidden={hasMaster ? true : undefined}
                className={cn(
                    'truncate text-[13px] leading-[1.3] font-semibold @max-[188px]/track-band:min-w-[34px] @max-[156px]/track-band:min-w-6',
                    hasMaster && !isMasterSelected ? 'text-text-secondary' : 'text-text-primary',
                    titleClassName
                )}
            >
                {hasMaster ? 'Master' : 'Tracks'}
            </strong>
            <MasterFreezeAlert onFocusLost={onFocusLost} />
        </Row>
    );
};
