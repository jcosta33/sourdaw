import { type ReactElement, useId, useRef, useState } from 'react';

import { getDawTabId } from '#/components/daw/DawTabStrip';
import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { useBacteriaPanel } from '../hooks/useBacteriaPanel';

import {
    type BacteriaSection,
    BacteriaHeader,
    BacteriaMotionSection,
    BacteriaSignalSection,
} from './BacteriaPanelSections';
import { BacteriaShapesSection } from './BacteriaShapesSections';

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
    const controlsRef = useRef<HTMLElement>(null);
    const SectionContent = SECTION_CONTENT[section];
    const [requestedTarget, setRequestedTarget] = useState<string>();

    // The sections share one scroller, so a newly chosen one would otherwise open where the last was left.
    const selectSection = (next: BacteriaSection): void => {
        if (next !== section && controlsRef.current) {
            controlsRef.current.scrollTop = 0;
        }
        setSection(next);
        setRequestedTarget(undefined);
    };

    const addModulation = (targetParam: string): void => {
        selectSection('Motion');
        setRequestedTarget(targetParam);
    };

    return (
        <div className="flex h-full min-h-0 min-w-0 flex-col">
            <BacteriaHeader
                panel={panel}
                section={section}
                tabsId={tabsId}
                panelId={panelId}
                onSelectSection={selectSection}
            />
            <Stack
                ref={controlsRef}
                as="section"
                aria-label="Bacteria controls"
                tabIndex={0}
                gap={2}
                // Shapes scrolls only in a smaller window, whose body already leaves the width handle its room.
                className={cn(
                    '@container/bacteria-controls isolate min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable] [&>*]:shrink-0',
                    section === 'Shapes' ? '[scrollbar-gutter:auto]' : 'device-window-scroller',
                    section === 'Signal' && 'px-4 pt-3.5 pb-4'
                )}
            >
                <div
                    id={panelId}
                    role="tabpanel"
                    aria-labelledby={getDawTabId(tabsId, section)}
                    className={cn(
                        'flex flex-col gap-2',
                        section === 'Signal' && 'gap-3',
                        section === 'Shapes' && 'grow'
                    )}
                >
                    <SectionContent panel={panel} requestedTarget={requestedTarget} onAddModulation={addModulation} />
                </div>
            </Stack>
        </div>
    );
};
