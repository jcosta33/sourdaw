import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import {
    ProofChamberAdvancedSection,
    ProofChamberAlgorithmSection,
    ProofChamberCoreSection,
    ProofChamberDecayEqSection,
    ProofChamberMotionSection,
    ProofChamberRoutingSection,
    ProofChamberSectionsNav,
    ProofChamberShimmerSection,
    ProofChamberToneSection,
} from './ProofChamberPanelSections';
import { ProofChamberTailSection } from './ProofChamberPanelTailSections';
import { useProofChamberPanel } from './useProofChamberPanel';

export const ProofChamberPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useProofChamberPanel(deviceId);
    return (
        <div className="@container h-full min-h-0">
            <Stack
                as="section"
                aria-label="Dutch Oven controls"
                tabIndex={0}
                className="proof-chamber-faceplate h-full min-h-0 min-w-0 overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable]"
            >
                <Stack gap={2} shrink={false} className="min-w-0">
                    <ProofChamberAlgorithmSection panel={panel} />
                    <div className="grid min-w-0 gap-2 @[56rem]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                        <div className="min-w-0 space-y-2">
                            <ProofChamberCoreSection panel={panel} />
                            <ProofChamberSectionsNav panel={panel} />
                            <div
                                id={panel.sectionId}
                                role="region"
                                aria-label={`${panel.section} controls`}
                                aria-describedby={
                                    panel.decayEqVisible && panel.decayEqGate.explanation
                                        ? panel.eqExplanationId
                                        : undefined
                                }
                                className="min-w-0"
                            >
                                <ProofChamberToneSection panel={panel} />
                                <ProofChamberDecayEqSection panel={panel} />
                                <ProofChamberShimmerSection panel={panel} />
                                <ProofChamberRoutingSection panel={panel} />
                                <ProofChamberMotionSection panel={panel} />
                                <ProofChamberAdvancedSection panel={panel} />
                            </div>
                        </div>
                        <ProofChamberTailSection panel={panel} />
                    </div>
                </Stack>
            </Stack>
        </div>
    );
};
