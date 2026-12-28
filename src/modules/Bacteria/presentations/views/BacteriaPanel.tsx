import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';

import { useBacteriaPanel } from '../hooks/useBacteriaPanel';

import {
    BacteriaBandMeters,
    BacteriaBandTabs,
    BacteriaGainRow,
    BacteriaHeader,
    BacteriaMetrics,
    BacteriaPresetRail,
    BacteriaTaskGrid,
} from './BacteriaPanelSections';

export const BacteriaPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useBacteriaPanel(deviceId);

    return (
        <div className="@container/bacteria bacteria-faceplate relative h-full min-h-0" style={{ overflow: 'hidden' }}>
            <Stack
                as="section"
                aria-label="Bacteria controls"
                tabIndex={0}
                gap={2}
                className="@container/bacteria-controls isolate h-full min-h-0 min-w-0 overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable] [&>*]:shrink-0"
            >
                <BacteriaHeader panel={panel} />
                <BacteriaBandTabs panel={panel} />
                <BacteriaGainRow panel={panel} />
                {panel.pickerOpen ? <BacteriaPresetRail panel={panel} /> : null}
                <BacteriaTaskGrid panel={panel} />
                <BacteriaMetrics panel={panel} />
                <BacteriaBandMeters panel={panel} />
            </Stack>
        </div>
    );
};
