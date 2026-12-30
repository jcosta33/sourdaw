import { type ReactElement, useId, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Stack } from '#/components/layout';

import { useBacteriaPanel } from '../hooks/useBacteriaPanel';

import {
    type BacteriaSection,
    BacteriaHeader,
    BacteriaMotionSection,
    BacteriaShapesSection,
    BacteriaSignalSection,
} from './BacteriaPanelSections';

const SECTION_CONTENT = {
    Signal: BacteriaSignalSection,
    Motion: BacteriaMotionSection,
    Shapes: BacteriaShapesSection,
};

export const BacteriaPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useBacteriaPanel(deviceId);
    const [section, setSection] = useState<BacteriaSection>('Signal');
    const tabsId = useId();
    const panelId = useId();
    const SectionContent = SECTION_CONTENT[section];

    return (
        <div className="flex h-full min-h-0 min-w-0 flex-col">
            <BacteriaHeader
                panel={panel}
                section={section}
                tabsId={tabsId}
                panelId={panelId}
                onSelectSection={setSection}
            />
            <Stack
                as="section"
                aria-label="Bacteria controls"
                tabIndex={0}
                gap={2}
                className="@container/bacteria-controls isolate min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable] [&>*]:shrink-0"
            >
                <div
                    id={panelId}
                    role="tabpanel"
                    aria-labelledby={getDawTabId(tabsId, section)}
                    className="flex flex-col gap-2"
                >
                    <SectionContent panel={panel} />
                </div>
            </Stack>
        </div>
    );
};
