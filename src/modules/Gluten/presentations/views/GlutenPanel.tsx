import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { GlutenPanelHeader } from './GlutenPanelHeader';
import { GlutenOverview } from './GlutenPanelOverview';
import { GlutenSectionContent } from './GlutenPanelSections';
import { useGlutenPanel } from './useGlutenPanel';

export const GlutenPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useGlutenPanel(deviceId);

    return (
        <div className="gluten-faceplate @container grid h-full min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] rounded-[26px]">
            <GlutenPanelHeader panel={panel} />

            <Stack
                as="section"
                ref={panel.workspaceRef}
                aria-label="Gluten workspace"
                tabIndex={0}
                gap={3}
                className="min-w-0 overflow-y-auto overscroll-contain p-3"
            >
                <GlutenOverview panel={panel} />
                <section id={panel.sectionId} ref={panel.sectionRef} aria-label={panel.section} className="shrink-0">
                    <GlutenSectionContent panel={panel} />
                </section>
            </Stack>
        </div>
    );
};
