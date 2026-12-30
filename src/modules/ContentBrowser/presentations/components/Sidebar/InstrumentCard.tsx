import { type ReactElement, useId } from 'react';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type DeviceArtId, deviceArt } from './deviceArt';

type InstrumentCardProps = {
    deviceId: DeviceArtId;
    label: string;
    kind: string;
    /** The long description: the card's title and its accessible description. */
    description: string;
    onClick: () => void;
};

// The card's device colour is one custom property, read by the artwork, the kind word and the gradient.
// Tailwind emits a `@theme` token only for a class it can see, so each device names its token literally.
export const DEVICE_COLOUR_CLASS_NAME: Record<DeviceArtId, string> = {
    fermenter: '[--d:var(--color-device-fermenter)]',
    toaster: '[--d:var(--color-device-toaster)]',
    levain: '[--d:var(--color-device-levain)]',
    crumbs: '[--d:var(--color-device-crumbs)]',
    'grand-boule': '[--d:var(--color-device-grand-boule)]',
    'dutch-oven': '[--d:var(--color-device-dutch-oven)]',
    gluten: '[--d:var(--color-device-gluten)]',
    grinder: '[--d:var(--color-device-grinder)]',
    bacteria: '[--d:var(--color-device-bacteria)]',
    crust: '[--d:var(--color-device-crust)]',
    proof: '[--d:var(--color-device-proof)]',
    yeast: '[--d:var(--color-device-yeast)]',
    scoring: '[--d:var(--color-device-scoring)]',
};

// The kind word is the device colour, darkened toward black in light so it reaches 4.5:1 on the card.
export const KIND_COLOUR_CLASS_NAME = 'text-[color-mix(in_oklab,var(--d)_var(--card-kind-share),black)]';

// The focus ring sits 2px inside the card, so a 3px band of the card floor under it keeps the ring on a dark ground.
export const CARD_FOCUS_BAND_CLASS_NAME =
    'focus-visible:shadow-[inset_0_0_0_3px_var(--color-card-floor),var(--shadow-recess)]';

// The gradient is drawn in the device colour mixed into the card floor, in oklab, as the drawing does.
export const CARD_GRADIENT_CLASS_NAME = cn(
    'bg-[radial-gradient(ellipse_62%_130%_at_82%_50%,color-mix(in_oklab,var(--d)_var(--card-tint),var(--color-card-floor)),var(--color-card-floor))]',
    'hover:bg-[radial-gradient(ellipse_75%_150%_at_80%_50%,color-mix(in_oklab,var(--d)_var(--card-tint-hover),var(--color-card-floor-hover)),var(--color-card-floor-hover))]'
);

export const InstrumentCard = ({ deviceId, label, kind, description, onClick }: InstrumentCardProps): ReactElement => {
    const nameId = useId();
    const kindId = useId();
    const descriptionId = useId();

    return (
        <button
            type="button"
            className={cn(
                'relative flex h-[58px] w-full shrink-0 cursor-pointer items-center justify-between overflow-hidden rounded-[4px] py-0 pr-2 pl-3 text-left shadow-[var(--shadow-recess)]',
                DEVICE_COLOUR_CLASS_NAME[deviceId],
                CARD_GRADIENT_CLASS_NAME,
                CARD_FOCUS_BAND_CLASS_NAME,
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
            title={description}
            aria-labelledby={`${nameId} ${kindId}`}
            aria-describedby={descriptionId}
            onClick={onClick}
        >
            <span className="grid gap-[2px] leading-[1.3]">
                <span id={nameId} className="text-sm leading-[1.3] tracking-[-0.01em] text-text-primary">
                    {label}
                </span>
                <span id={kindId} className={cn('text-[11px] tracking-[0.01em]', KIND_COLOUR_CLASS_NAME)}>
                    {kind}
                </span>
            </span>
            <span id={descriptionId} className="sr-only">
                {description}
            </span>
            <svg
                viewBox="0 0 160 96"
                aria-hidden="true"
                focusable="false"
                className="forced-colors:hidden block h-auto w-[84px] shrink-0 fill-none stroke-(--d) stroke-[1.5px] [stroke-linecap:round] [stroke-linejoin:round] text-(--d)"
            >
                {deviceArt(deviceId).map((mark) => (
                    <path key={mark.d} d={mark.d} style={mark.style} />
                ))}
            </svg>
        </button>
    );
};
