import { type ReactElement } from 'react';

import { type PadState } from '../../../models/ToasterKit';

import { KitGroup } from './kitKnobs';
import { SelectedPadGroup } from './padKnobs';
import { PatternToolsGroup } from './patternTools';
import { type ToasterPanelModel } from './useToasterPanel';

const Groove = (): ReactElement => (
    <span aria-hidden="true" className="daw-groove-y -mx-px hidden w-0.5 shrink-0 @min-[1104px]:block" />
);

/** Three groups on one line; narrower than they need, they wrap as whole groups. */
export const PanelFooter = ({
    panel,
    selectedPad,
}: {
    panel: ToasterPanelModel;
    selectedPad: PadState;
}): ReactElement => (
    <footer className="flex shrink-0 flex-wrap items-stretch device-window-content gap-[18px] py-[14px] @min-[1104px]:h-[154px] @min-[1104px]:flex-nowrap">
        <SelectedPadGroup
            deviceId={panel.deviceId}
            selectedPadIndex={panel.state.selectedPadIndex}
            selectedPad={selectedPad}
            capabilities={panel.capabilities}
        />
        <Groove />
        <KitGroup deviceId={panel.deviceId} kit={panel.state.kit} />
        <Groove />
        <PatternToolsGroup panel={panel} />
    </footer>
);
