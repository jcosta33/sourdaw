import { type ReactElement, useId } from 'react';

import { padColorStyle } from '#/components/daw/padColorStyle';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { getDrumEngineLabel } from '../../models/GetDrumEngineLabel';

import { type PadView } from './getPadView';
import { PadElement } from './PadElement';
import { PadName } from './PadName';
import { type PadPress } from './usePadPress';

/** The quietest text on a pad. It steps up while the pad is pressed in, whose face is darker. */
const QUIET_TEXT = 'text-text-tertiary in-data-struck:text-text-secondary';

type ToasterPadProps = {
    index: number;
    view: PadView;
    struck: boolean;
    press: PadPress;
};

function PadNameLine({ view }: { view: PadView }): ReactElement {
    if (view.levelText !== null) {
        return (
            <span data-pad-name="" className="absolute top-[7px] right-1.5 left-2 flex flex-col text-(--pad-text)">
                <span className="truncate text-xs/[15px] font-[450] tabular-nums">{view.levelText}</span>
                <span className="truncate text-[11px]/[13px]">{view.name}</span>
            </span>
        );
    }
    return (
        <span className="absolute top-[7px] right-1.5 left-2 flex items-baseline gap-[3px]">
            <span data-pad-name="" className="line-clamp-2 min-w-0 flex-1 text-xs/[15px] font-[450] wrap-anywhere">
                <PadName name={view.name} />
            </span>
            {view.chokeGroup > 0 ? (
                <span className={cn('shrink-0 text-[11px]/[13px] tabular-nums', QUIET_TEXT)}>C{view.chokeGroup}</span>
            ) : null}
        </span>
    );
}

function PadEngineLine({ view, muteId }: { view: PadView; muteId: string }): ReactElement {
    return (
        <span className="absolute right-1.5 bottom-[7px] left-2 flex items-baseline justify-between gap-1 text-[11px]/[13px]">
            <span
                data-pad-engine=""
                className={cn(
                    'min-w-0 truncate',
                    view.chosen === true || view.levelText !== null ? 'text-(--pad-text)' : QUIET_TEXT
                )}
                title={view.engineType}
            >
                {getDrumEngineLabel(view.engineType)}
            </span>
            {view.muted ? (
                <span id={muteId} className={cn('shrink-0', QUIET_TEXT)}>
                    Mute
                </span>
            ) : null}
        </span>
    );
}

export const ToasterPad = ({ index, view, struck, press }: ToasterPadProps): ReactElement => {
    const muteId = useId();

    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            data-testid={`toaster-pad-${index}`}
            className={cn(
                'pad-tint toaster-pad relative block min-h-0 min-w-0 rounded-sm text-left font-normal whitespace-normal text-text-secondary transition-[color] select-none hover:text-text-primary aria-pressed:text-text-primary',
                // A pad's edge can be as light as the ring, so 1px of sheet parts the two.
                'focus-visible:ring-0 focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid'
            )}
            style={padColorStyle(view.color)}
            aria-label={view.label}
            // The label replaces what the pad holds, so the word it shows has to describe it.
            aria-describedby={view.muted ? muteId : undefined}
            title={view.label}
            aria-pressed={view.chosen}
            data-struck={struck || undefined}
            onClick={(event) => press.click(index, event)}
            onMouseDown={(event) => press.mouseDown(index, event)}
            onMouseUp={(event) => press.mouseUp(index, event)}
            onMouseLeave={() => press.mouseLeave(index)}
            onKeyDown={(event) => press.keyDown(index, event)}
            onKeyUp={(event) => press.keyUp(index, event)}
            onBlur={() => press.blur(index)}
        >
            <PadElement index={index} out={view.elementOut} isLevel={view.levelText !== null} />
            <span data-pad-content="" className="absolute inset-0">
                <PadNameLine view={view} />
                <PadEngineLine view={view} muteId={muteId} />
            </span>
        </Button>
    );
};
