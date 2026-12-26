import { type ReactElement, type RefObject, useRef } from 'react';

import { cn } from '#/utils/Styles/cn';

import { selectTrack } from '../../useCases/toggleTrackState/selectTrack';

import { getMasterBarRoom, MASTER_BARS_LEFT } from './masterBars';
import { useMasterDisplayDrawing } from './useMasterDisplayDrawing';

type MasterDisplayProps = {
    masterTrackId: string;
    isSelected: boolean;
    /** The band's height. */
    height: number;
    /** The first of the keys that always show, which the bars stay clear of. */
    keyRef: RefObject<HTMLButtonElement | null>;
    optionsKeyRef: RefObject<HTMLButtonElement | null>;
    isOptionsKeyInSight: boolean;
};

/**
 * The master's own key, filling the band under the track list's keys: it selects the master and shows
 * the spectrum of its output. The band writes the name over it.
 */
export const MasterDisplay = (props: MasterDisplayProps): ReactElement => {
    const { masterTrackId, isSelected, height, keyRef, optionsKeyRef, isOptionsKeyInSight } = props;
    const buttonRef = useRef<HTMLButtonElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const room = getMasterBarRoom(height);
    useMasterDisplayDrawing({
        boxRef: buttonRef,
        canvasRef,
        keyRef,
        optionsKeyRef,
        isOptionsKeyInSight,
        room,
        isSelected,
    });

    return (
        <button
            ref={buttonRef}
            type="button"
            aria-label="Master"
            aria-pressed={isSelected}
            data-master-display
            onClick={() => selectTrack(masterTrackId)}
            className={cn(
                'absolute inset-0 cursor-pointer outline-none focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring',
                isSelected &&
                    'bg-[linear-gradient(90deg,var(--color-master-corner-wash),var(--color-master-corner-end)_80%)] shadow-[inset_0_1px_var(--color-timeline-band-line)] forced-colors:bg-none'
            )}
        >
            {room === null ? null : (
                <canvas
                    ref={canvasRef}
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-0 block"
                    style={{ left: MASTER_BARS_LEFT, height: room }}
                />
            )}
        </button>
    );
};
