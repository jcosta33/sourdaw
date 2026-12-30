import { type ReactElement, type Ref } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type LoopSlot } from '../../stores/loopStationStore';
import { type LoopSlotCellDescription } from '../helpers/describeLoopSlotCell';
import { useLoopSoundPath } from '../hooks/useLoopSoundPath';

import { LoopSlotHand } from './LoopSlotHand';

type Disc = LoopSlotCellDescription['disc'];

type LoopSlotDiscProps = {
    ref: Ref<HTMLButtonElement>;
    slot: LoopSlot;
    disc: Disc;
    /** The slot is sounding or recording, so its glyph is drawn at full strength. */
    lit: boolean;
    label: string;
    /** The computer key that plays this slot while the keys are armed. */
    keyShortcuts: string | undefined;
    onPress: () => void;
};

type RingShape = { radius: number; width: number; dashes?: string };

// On the 54 grid. The thin ring is 2px on the 48px disc and runs outside the sound, never through it.
const RING_SHAPES: Record<Exclude<Disc['ring'], 'none'>, RingShape> = {
    solid: { radius: 20, width: 4 },
    dashed: { radius: 20, width: 4, dashes: '6 4.47' },
    thin: { radius: 25, width: 2.25 },
};

function DiscRing({ disc }: { disc: Disc }): ReactElement | null {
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
    const { radius, width, dashes } = RING_SHAPES[disc.ring];
    return (
        <circle
            cx="27"
            cy="27"
            r={radius}
            fill="none"
            strokeWidth={width}
            strokeDasharray={dashes}
            className="stroke-loop-record forced-colors:stroke-[Highlight]"
        />
    );
}

/** The loop's own sound, once round. It draws nothing until the loop's audio is loaded. */
function DiscSound({
    bufferId,
    look,
}: {
    bufferId: string | undefined;
    look: Exclude<Disc['sound'], 'none'>;
}): ReactElement | null {
    const path = useLoopSoundPath(bufferId);
    if (path === null) {
        return null;
    }
    return (
        <path
            d={path}
            data-sound={look}
            fill="none"
            strokeWidth="1.5"
            className="loop-sound forced-colors:stroke-[CanvasText]"
        />
    );
}

/** A slot's round transport key: it stops what is running and plays what is not. */
export const LoopSlotDisc = ({
    ref,
    slot,
    disc,
    lit,
    label,
    keyShortcuts,
    onPress,
}: LoopSlotDiscProps): ReactElement => {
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
            aria-keyshortcuts={keyShortcuts}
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
                {disc.sound === 'none' ? null : <DiscSound bufferId={slot.audioBufferId} look={disc.sound} />}
                {disc.action === 'stop' ? (
                    <rect data-glyph="stop" x="23" y="23" width="8" height="8" rx="1.2" className="fill-current" />
                ) : (
                    <path data-glyph="play" d="M24 22.2 32 27 24 31.8Z" className={playClassName} />
                )}
            </svg>
            {disc.turns ? <LoopSlotHand slot={slot} /> : null}
        </Button>
    );
};
