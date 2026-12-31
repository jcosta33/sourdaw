import { type ReactElement } from 'react';

import { Slider } from '#/components/ui/slider';

export type PianoRollZoomProps = {
    zoom: number;
    onZoomChange: (zoom: number) => void;
    rowHeight: number;
    onRowHeightChange: (rowHeight: number) => void;
};

type ZoomSliderProps = PianoRollZoomProps & {
    axis: 'horizontal' | 'vertical';
    className: string;
};

/** One of the two zoom sliders: horizontal in percent, vertical in pixels per row. */
export function PianoRollZoomSlider({
    axis,
    className,
    zoom,
    onZoomChange,
    rowHeight,
    onRowHeightChange,
}: ZoomSliderProps): ReactElement {
    if (axis === 'horizontal') {
        return (
            <Slider
                value={[zoom * 100]}
                onValueChange={([value]) => {
                    if (value !== undefined) {
                        onZoomChange(value / 100);
                    }
                }}
                min={25}
                max={400}
                step={25}
                className={className}
                aria-label="Horizontal zoom"
            />
        );
    }
    return (
        <Slider
            value={[rowHeight]}
            onValueChange={([value]) => {
                if (value !== undefined) {
                    onRowHeightChange(value);
                }
            }}
            min={8}
            max={32}
            step={1}
            className={className}
            aria-label="Vertical zoom"
        />
    );
}
