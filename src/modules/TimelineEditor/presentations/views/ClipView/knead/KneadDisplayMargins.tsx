import { type ReactElement, useState } from 'react';

import { PITCH_RAIL_WIDTH, TOTAL_ROWS } from '../../../helpers/pianoRollConstants';
import { createPianoRollPointedSignal } from '../../../helpers/pianoRollPointedSignal';
import { PianoRollKeyRail } from '../pianoRoll/PianoRollKeyRail';

import { KNEAD_STRIP_HEIGHT } from './kneadEditorModel';

const PITCHES_FROM_TOP = Array.from({ length: TOTAL_ROWS }, (_, row) => TOTAL_ROWS - 1 - row);

type KneadKeyColumnProps = {
    hasNotes: boolean;
    rowHeight: number;
    contentHeight: number;
    keyRoot: number;
    scaleName: string;
};

/** The piano roll's keys beside the rows, or only their ground while there are no notes. */
export function KneadKeyColumn({
    hasNotes,
    rowHeight,
    contentHeight,
    keyRoot,
    scaleName,
}: KneadKeyColumnProps): ReactElement {
    const [pointed] = useState(createPianoRollPointedSignal);

    if (!hasNotes) {
        return (
            <div
                className="sticky left-0 z-10 shrink-0 bg-[var(--color-piano-roll-rail)]"
                style={{ width: PITCH_RAIL_WIDTH, height: contentHeight }}
            />
        );
    }
    return (
        <PianoRollKeyRail
            visiblePitches={PITCHES_FROM_TOP}
            rowHeight={rowHeight}
            contentHeight={contentHeight}
            scaleName={scaleName}
            scaleRoot={keyRoot}
            pointed={pointed}
        />
    );
}

/** Names the strip under the keys. */
export function KneadStripLabel({ top }: { top: number }): ReactElement {
    return (
        <div
            aria-hidden="true"
            className="absolute left-0 z-20 flex flex-col justify-center whitespace-nowrap bg-[var(--color-piano-roll-rail)] px-1 text-caption leading-4 text-[var(--color-text-secondary)]"
            style={{ top, width: PITCH_RAIL_WIDTH, height: KNEAD_STRIP_HEIGHT }}
        >
            <span>Out of tune</span>
            <span>cents</span>
        </div>
    );
}
