import { type CSSProperties, type KeyboardEvent, type ReactElement, type RefObject, useLayoutEffect } from 'react';

import { ChordPickerPopover } from './ChordTrackMenu';
import { type ChordQuality } from './chordTrackModel';

type ChordPickerCardProps = {
    cardRef: RefObject<HTMLDivElement | null>;
    /** The control that asked for the picker, which gets the focus back when it closes. */
    openerRef: RefObject<HTMLElement | null>;
    onPick: (root: number, quality: ChordQuality) => void;
    onClose: () => void;
    className?: string;
    style?: CSSProperties;
    popoverClassName?: string;
};

/** The chord picker as the keyboard works it: the focus goes in, Escape closes, and the focus goes back. */
export const ChordPickerCard = ({
    cardRef,
    openerRef,
    onPick,
    onClose,
    className,
    style,
    popoverClassName,
}: ChordPickerCardProps): ReactElement => {
    useLayoutEffect(() => {
        const opener = openerRef.current;
        cardRef.current?.querySelector('button')?.focus();
        return () => opener?.focus();
    }, [cardRef, openerRef]);

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
        }
        // These press the focused chord; they must not also reach the transport shortcuts.
        if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation();
        }
    };

    return (
        <div ref={cardRef} className={className} style={style} onKeyDown={handleKeyDown}>
            <ChordPickerPopover className={popoverClassName} onPick={onPick} />
        </div>
    );
};
