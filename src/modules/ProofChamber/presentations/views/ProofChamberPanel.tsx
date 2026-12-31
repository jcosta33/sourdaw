import { type ReactElement } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Stack } from '#/components/layout';

import { ProofChamberPanelHeader } from './ProofChamberPanelHeader';
import {
    ProofChamberAdvancedSection,
    ProofChamberAlgorithmKeys,
    ProofChamberCoreSection,
    ProofChamberDecayEqSection,
    ProofChamberMotionSection,
    ProofChamberSectionsNav,
    ProofChamberShimmerSection,
    ProofChamberSignalFlow,
    ProofChamberToneSection,
} from './ProofChamberPanelSections';
import { ProofChamberTailSection } from './ProofChamberPanelTailSections';
import { useProofChamberPanel, type ProofChamberPanelModel } from './useProofChamberPanel';

const ProofChamberReverbView = ({ panel }: { panel: ProofChamberPanelModel }): ReactElement => (
    <Stack gap={3} className="min-w-0">
        <ProofChamberAlgorithmKeys panel={panel} />
        <div className="grid min-w-0 gap-2 @[56rem]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="min-w-0 space-y-2">
                <ProofChamberCoreSection panel={panel} />
                <ProofChamberSectionsNav panel={panel} />
                <div
                    id={panel.sectionId}
                    role="region"
                    aria-label={`${panel.section} controls`}
                    aria-describedby={
                        panel.decayEqVisible && panel.decayEqGate.explanation ? panel.eqExplanationId : undefined
                    }
                    className="min-w-0"
                >
                    <ProofChamberToneSection panel={panel} />
                    <ProofChamberDecayEqSection panel={panel} />
                    <ProofChamberShimmerSection panel={panel} />
                    <ProofChamberMotionSection panel={panel} />
                    <ProofChamberAdvancedSection panel={panel} />
                </div>
            </div>
            <ProofChamberTailSection panel={panel} />
        </div>
    </Stack>
);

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
