import { type ReactElement, type Ref } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type LoopSlotCellDescription } from '../helpers/describeLoopSlotCell';

type LoopSlotDiscProps = {
    ref: Ref<HTMLButtonElement>;
    disc: LoopSlotCellDescription['disc'];
    /** The slot is sounding or recording, so its glyph is drawn at full strength. */
    lit: boolean;
    label: string;
    onPress: () => void;
};

function DiscRing({ disc }: { disc: LoopSlotCellDescription['disc'] }): ReactElement | null {
    if (disc.disabled) {
        return (
            <circle
                cx="27"
                cy="27"
                r="14"
                fill="none"
                strokeWidth="1"
                className="stroke-choice-idle opacity-50 forced-colors:stroke-[GrayText]"
            />
        );
    }
    if (disc.ring === 'none') {
        return null;
    }
    return (
        <circle
            cx="27"
            cy="27"
            r="20"
            fill="none"
            strokeWidth={disc.ring === 'thin' ? 2 : 4}
            strokeDasharray={disc.ring === 'dashed' ? '6 4.47' : undefined}
            className="stroke-loop-record forced-colors:stroke-[Highlight]"
        />
    );
}

/** A slot's round transport key: it stops what is running and plays what is not. */
export const LoopSlotDisc = ({ ref, disc, lit, label, onPress }: LoopSlotDiscProps): ReactElement => {
    const playClassName = cn('fill-current', disc.disabled && 'opacity-35');

    return (
        <Button
            ref={ref}
            variant="bare"
            size="bare"
            className={cn(
                'daw-recess absolute top-2.5 left-3.5 size-12 rounded-full disabled:opacity-100',
                'forced-colors:border forced-colors:border-[ButtonText] forced-colors:disabled:border-[GrayText]',
                lit ? 'text-text-primary' : 'text-text-secondary'
            )}
            aria-label={label}
            disabled={disc.disabled}
            // The one key stops and plays, so a second press of a double click or a held key would undo the first.
            onClick={(event) => {
                if (event.detail <= 1) {
                    onPress();
                }
            }}
            onKeyDown={(event) => {
                if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault();
                }
            }}
        >
            <svg viewBox="0 0 54 54" className="size-full" aria-hidden="true" data-ring={disc.ring}>
                <DiscRing disc={disc} />
                {disc.action === 'stop' ? (
                    <rect data-glyph="stop" x="23" y="23" width="8" height="8" rx="1.2" className="fill-current" />
                ) : (
                    <path data-glyph="play" d="M24 22.2 32 27 24 31.8Z" className={playClassName} />
                )}
            </svg>
        </Button>
    );
};
