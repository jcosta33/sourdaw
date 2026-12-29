import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { useYeastPanel } from './useYeastPanel';
import { YeastNotesSection } from './YeastNotesSection';
import { YeastPanelHeader } from './YeastPanelHeader';
import { YeastPhraseSection } from './YeastPhraseSection';
import { YeastRackSection } from './YeastRackSection';

export const YeastPanel = ({ deviceId = null }: { deviceId?: string | null }): ReactElement => {
    const panel = useYeastPanel(deviceId);
    const { task, viewportRef } = panel;

    return (
        <div className="@container h-full min-h-0">
            <Stack
                role="region"
                aria-label="Yeast rack panel"
                gap={1}
                className="yeast-faceplate h-full min-h-0 rounded-xl p-1 @[480px]:gap-2 @[480px]:p-2"
            >
                <YeastPanelHeader panel={panel} />

                <Stack
                    as="section"
                    ref={viewportRef}
                    aria-label="Rack controls"
                    tabIndex={0}
                    className="min-w-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline focus-visible:-outline-offset-1 focus-visible:outline-ring"
                >
                    <div
                        hidden={task !== 'Phrase'}
                        className="shrink-0"
                        onFocus={panel.handlePhraseFocus}
                        onBlur={panel.handlePhraseBlur}
                    >
                        <YeastPhraseSection panel={panel} />
                    </div>
                    <div hidden={task !== 'Rack'} className="shrink-0">
                        <YeastRackSection panel={panel} />
                    </div>
                    <div hidden={task !== 'Notes'} className="shrink-0">
                        <YeastNotesSection panel={panel} />
                    </div>
                </Stack>
            </Stack>
        </div>
    );
};
