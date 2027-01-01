import { type ComponentProps, type ReactElement } from 'react';

import { signalColorStyle } from '#/components/daw/signalTintStyle';
import { cn } from '#/utils/Styles/cn';
import { HEADER_ITEM_PROPS } from '#/utils/UI/keepFocusOnPress';

import { RULER_CLOTH_WIDTH, RULER_POLE_WIDTH, type RulerFlag } from './rulerFlagLayout';

/** The hit area: from just left of the pole to past the cloth, and on over the name. */
const HIT_WIDTH = 12;
const HIT_LEFT_OF_POLE = 1;

/** A chosen colour, mixed toward the line token as a section's top line is, so it reads on the ground. */
const TINT_INK_CLASS =
    '[--flag-ink:color-mix(in_oklab,var(--signal)_var(--timeline-flag-cloth-mix),var(--color-timeline-section-line))]';

/** The pole: the theme says how much of the flag's ink it carries over its ground. */
const NEUTRAL_POLE_CLASS =
    'bg-[color-mix(in_oklab,var(--color-text-secondary)_var(--timeline-flag-pole-share),var(--color-timeline-flag-pole-ground))]';
const TINTED_POLE_CLASS =
    'bg-[color-mix(in_oklab,var(--flag-ink)_var(--timeline-flag-pole-share),var(--color-timeline-flag-pole-ground))]';

type RulerMarkerFlagProps = Omit<ComponentProps<'button'>, 'type' | 'className' | 'style' | 'children'> & {
    flag: RulerFlag;
};

export const RulerMarkerFlag = ({ flag, ...buttonProps }: RulerMarkerFlagProps): ReactElement => {
    const hitLeft = flag.poleX - HIT_LEFT_OF_POLE;

    return (
        <div
            className={flag.tint === null ? undefined : TINT_INK_CLASS}
            style={flag.tint === null ? undefined : signalColorStyle(flag.tint)}
        >
            <span
                aria-hidden="true"
                data-testid="marker-pole"
                className={cn(
                    'absolute bottom-0 top-[7px] forced-colors:bg-[CanvasText]',
                    flag.tint === null ? NEUTRAL_POLE_CLASS : TINTED_POLE_CLASS
                )}
                style={{ left: flag.poleX, width: RULER_POLE_WIDTH }}
            />
            {/* The ruler's canvas draws the name; the button only reaches over it to take its presses. */}
            <button
                type="button"
                className={cn(
                    'pointer-events-auto absolute top-1.5 block h-4 cursor-grab rounded-micro p-0 outline-none',
                    'focus-visible:outline-hidden focus-visible:-outline-offset-2 active:cursor-grabbing',
                    'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
                    flag.tint === null ? 'text-text-secondary' : 'text-[color:var(--flag-ink)]'
                )}
                style={{ left: hitLeft, width: HIT_WIDTH }}
                title={flag.name}
                {...buttonProps}
                {...HEADER_ITEM_PROPS}
            >
                <span
                    aria-hidden="true"
                    data-testid="marker-cloth"
                    className="absolute top-px h-1.5 bg-current [clip-path:polygon(0_0,100%_0,65%_50%,100%_100%,0_100%)] forced-colors:bg-[CanvasText]"
                    style={{ left: HIT_LEFT_OF_POLE + RULER_POLE_WIDTH, width: RULER_CLOTH_WIDTH }}
                />
                {flag.nameSpan ? (
                    <span
                        aria-hidden="true"
                        className="absolute top-0.5 h-[13px]"
                        style={{ left: flag.nameSpan.x - hitLeft, width: flag.nameSpan.width }}
                    />
                ) : null}
            </button>
        </div>
    );
};
