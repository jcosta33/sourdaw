import { type ReactElement } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Stack } from '#/components/layout';

import { ProofChamberPanelHeader } from './ProofChamberPanelHeader';
import { ProofChamberAlgorithmKeys, ProofChamberControlGroups } from './ProofChamberPanelSections';
import { ProofChamberDecayTimes, ProofChamberTailSection } from './ProofChamberPanelTailSections';
import { ProofChamberSignalFlow, ProofChamberSignalFlowReadout } from './ProofChamberSignalFlowSection';
import { useProofChamberPanel, type ProofChamberPanelModel } from './useProofChamberPanel';

const ProofChamberReverbView = ({ panel }: { panel: ProofChamberPanelModel }): ReactElement => (
    <Stack className="min-w-0">
        <ProofChamberTailSection panel={panel} />
        <ProofChamberControlGroups panel={panel} />
    </Stack>
);

function renderTopReadout(panel: ProofChamberPanelModel): ReactElement {
    if (panel.view === 'reverb') {
        return <ProofChamberDecayTimes panel={panel} />;
    }
    return <ProofChamberSignalFlowReadout panel={panel} />;
}

export const ProofChamberPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useProofChamberPanel(deviceId);
    return (
        <div className="@container flex h-full min-h-0 min-w-0 flex-col">
            <ProofChamberPanelHeader panel={panel} />
            <Stack
                as="section"
                aria-label="Dutch Oven controls"
                tabIndex={0}
                className="device-window-scroller min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
            >
                <Stack shrink={false} className="device-window-content min-w-0 pt-3.5 pb-2">
                    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                        <ProofChamberAlgorithmKeys panel={panel} />
                        {renderTopReadout(panel)}
                    </div>
                    <div
                        id={panel.viewPanelId}
                        role="tabpanel"
                        aria-labelledby={getDawTabId(panel.viewTabsId, panel.view)}
                    >
                        {/* Both stay mounted, so that a loaded impulse file outlasts a change of tab. */}
                        <div hidden={panel.view !== 'reverb'}>
                            <ProofChamberReverbView panel={panel} />
                        </div>
                        <div hidden={panel.view !== 'signal-flow'}>
                            <ProofChamberSignalFlow panel={panel} />
                        </div>
                    </div>
                </Stack>
            </Stack>
        </div>
    );
};
