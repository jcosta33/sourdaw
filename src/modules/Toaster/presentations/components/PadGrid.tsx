import { type ReactElement } from 'react';

import { Grid } from '#/components/layout';

import { TOASTER_PAD_COUNT, type PadState } from '../../models/ToasterKit';

import { type SixteenLevelsTarget } from '../../useCases/sixteenLevels';

import { getPadView } from './getPadView';
import { findPadLight, lightPadElement } from './padLight';
import { ToasterPad } from './ToasterPad';
import { usePadPress } from './usePadPress';
import { useStruckPads } from './useStruckPads';

type PadGridProps = {
    pads: PadState[];
    selectedIndex: number;
    onSelectPad: (index: number) => void;
    onTriggerPad: (index: number) => void;
    sixteenLevelsTarget?: SixteenLevelsTarget | null;
    targetPadName?: string;
    onReleasePad?: (index: number) => void;
};

export const PadGrid = ({
    pads,
    selectedIndex,
    onSelectPad,
    onTriggerPad,
    sixteenLevelsTarget,
    targetPadName,
    onReleasePad,
}: PadGridProps): ReactElement => {
    const { struckPads, strike } = useStruckPads(Math.min(pads.length, TOASTER_PAD_COUNT));
    const views = pads
        .slice(0, TOASTER_PAD_COUNT)
        .map((pad, index) => getPadView({ pads, pad, index, selectedIndex, sixteenLevelsTarget, targetPadName }));

    const press = usePadPress({
        isSixteenLevels: Boolean(sixteenLevelsTarget),
        onSelectPad,
        onTriggerPad,
        onReleasePad,
        onStrike: (index, element) => {
            strike(index);
            if (views[index]?.audible) {
                lightPadElement(findPadLight(element, index), 1);
            }
        },
    });

    return (
        <Grid cols={4} data-pad-grid="" className="min-h-0 flex-1 grid-rows-4 gap-x-[5px] gap-y-[7px]">
            {views.map((view, index) => (
                <ToasterPad
                    key={pads[index]?.id}
                    index={index}
                    view={view}
                    struck={struckPads.has(index)}
                    press={press}
                />
            ))}
        </Grid>
    );
};
