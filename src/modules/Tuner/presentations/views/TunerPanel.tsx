import { type ReactElement, useId } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';

import { useTunerPanel } from '../hooks/useTunerPanel';

import { TunerHeaderSlots, TunerStage, TunerStatusAnnouncement } from './TunerPanelSections';

export const TunerPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useTunerPanel(deviceId);
    const tabsId = useId();
    const panelId = useId();
    return (
        <div className="@container flex h-full min-h-0 flex-col">
            <TunerStatusAnnouncement panel={panel} />
            <TunerHeaderSlots panel={panel} tabsId={tabsId} panelId={panelId} />
            <div
                role="tabpanel"
                id={panelId}
                aria-labelledby={getDawTabId(tabsId, panel.state.mode)}
                className="flex min-h-0 flex-1 overflow-y-auto overscroll-contain px-(--device-window-inset) py-[13px]"
            >
                <TunerStage panel={panel} />
            </div>
        </div>
    );
};
