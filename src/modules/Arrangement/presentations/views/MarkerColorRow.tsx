import { type ComponentProps, type ReactElement } from 'react';

import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { resolveMarkerColorName } from '#/utils/markerColorPalette';

import { MARKER_COLOR_PRESETS } from '../../models/ColorPalette';

import { isDefaultMarkerColor } from './rulerFlagLayout';

/**
 * One neutral swatch, which writes a new marker's colour, and one for each colour that tints a flag.
 * The other colours a marker gets unasked look neutral on the ruler, so none of them is offered.
 */
const MARKER_SWATCHES: ComponentProps<typeof DawSwatchRow>['colors'] = [
    { label: 'Default', value: MARKER_COLOR_PRESETS[0], paint: 'var(--color-text-secondary)' },
    ...MARKER_COLOR_PRESETS.filter((color) => !isDefaultMarkerColor(color)).map((color) => ({
        label: `Set color ${resolveMarkerColorName(color) ?? color}`,
        value: color,
    })),
];

/** Whether two marker colours show as the same flag. */
const isSameMarkerLook = (first: string, second: string): boolean =>
    first === second || (isDefaultMarkerColor(first) && isDefaultMarkerColor(second));

type MarkerColorRowProps = {
    /** The colour of the marker the chips are for. */
    markerColor: string | undefined;
    onPick: (color: string) => void;
    onClose: () => void;
};

export const MarkerColorRow = ({ markerColor, onPick, onClose }: MarkerColorRowProps): ReactElement => {
    const shownColor = MARKER_SWATCHES.find(
        (swatch) => markerColor !== undefined && isSameMarkerLook(markerColor, swatch.value)
    )?.value;

    return (
        <div className="pl-[26px] pr-2 pb-1.5">
            <DawSwatchRow
                colors={MARKER_SWATCHES}
                value={shownColor}
                tone="section"
                onChange={(color) => {
                    // Picking what the flag already shows writes nothing.
                    if (color !== shownColor) {
                        onPick(color);
                    }
                    onClose();
                }}
            />
        </div>
    );
};
