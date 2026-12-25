import { type ReactElement, useRef } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type NoteRepeatRate } from '../../../useCases/noteRepeat';
import { PadGrid } from '../../components/PadGrid';

import { PadPlayheadLights } from './padPlayheadLights';
import { SixteenLevelsTargetSelect } from './panelControls';
import { type ToasterPanelModel } from './useToasterPanel';

type PanelSectionProps = { panel: ToasterPanelModel };

function PadTools({ panel }: PanelSectionProps): ReactElement {
    return (
        <Row align="center" data-pad-tools="" className="min-h-7 flex-wrap gap-1.5">
            <Button
                type="button"
                size="panel"
                aria-pressed={panel.is16Levels}
                aria-label="16 Levels mode"
                onClick={panel.onToggle16Levels}
            >
                16 levels
            </Button>
            {panel.is16Levels ? (
                <SixteenLevelsTargetSelect
                    value={panel.effectiveTarget}
                    capabilities={panel.capabilities}
                    onChange={panel.setSixteenLevelsTarget}
                />
            ) : null}
            <Button
                type="button"
                size="panel"
                className="ml-auto"
                aria-pressed={panel.isRepeatActive}
                aria-label="Note repeat mode"
                onClick={panel.onToggleRepeat}
            >
                Repeat
            </Button>
            <DawCompactSelect
                size="panel"
                value={panel.repeatRate}
                onChange={(event) => panel.setRepeatRate(event.target.value as NoteRepeatRate)}
                aria-label="Note repeat rate"
            >
                <option value="1/4">1/4</option>
                <option value="1/8">1/8</option>
                <option value="1/16">1/16</option>
                <option value="1/32">1/32</option>
                <option value="1/4t">1/4T</option>
                <option value="1/8t">1/8T</option>
                <option value="1/16t">1/16T</option>
                <option value="1/32t">1/32T</option>
            </DawCompactSelect>
        </Row>
    );
}

export const PadsColumn = ({ panel }: PanelSectionProps): ReactElement => {
    const padsRef = useRef<HTMLDivElement>(null);

    return (
        // Short of its 396px it leaves 1px of its room: with the 1px the window's edge keeps, that is the 2px a
        // focused pad's ring needs beside a scrollbar that takes room.
        <section
            aria-label="Pads"
            className="flex w-[calc(100%-1px)] max-w-[396px] shrink-0 flex-col gap-2.5 @min-[936px]:w-[396px]"
        >
            <PadTools panel={panel} />
            <div ref={padsRef} className="flex min-h-[406px] flex-1 flex-col">
                <PadGrid
                    pads={panel.state.kit.pads}
                    selectedIndex={panel.state.selectedPadIndex}
                    onSelectPad={panel.onSelectPad}
                    onTriggerPad={panel.onTriggerPad}
                    sixteenLevelsTarget={panel.is16Levels ? panel.effectiveTarget : null}
                    targetPadName={panel.selectedPad?.name}
                    onReleasePad={panel.onReleasePad}
                />
                {/* The pads are levels of one drum in 16 Levels, so the pattern's pads are not these. */}
                {panel.is16Levels ? null : <PadPlayheadLights deviceId={panel.deviceId} padsRef={padsRef} />}
            </div>
        </section>
    );
};
