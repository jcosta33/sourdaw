import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';

import { PadsColumn } from './toaster/padsColumn';
import { PanelFooter } from './toaster/panelFooter';
import { PanelHeader } from './toaster/panelHeader';
import { SequenceColumn } from './toaster/sequenceColumn';
import { getSequenceBoxId } from './toaster/sequenceBoxId';
import { KitShelf } from './toaster/kitShelf';
import { type ToasterPanelModel, useToasterPanel } from './toaster/useToasterPanel';

function NoPadsFallback({ panel }: { panel: ToasterPanelModel }): ReactElement {
    return (
        <Stack className="device-window-content h-full min-h-0 py-4">
            <PanelHeader panel={panel} hasViews={false} />
            {panel.isKitsOpen ? (
                <div id={getSequenceBoxId(panel.deviceId)} className="min-h-0 flex-1">
                    <KitShelf panel={panel} />
                </div>
            ) : (
                <Row justify="center" className="min-h-0 flex-1 text-center">
                    <Stack gap={2}>
                        <div className="text-xs font-[450] text-text-primary">This kit has no pads</div>
                        <div className="text-[11px] text-text-tertiary">
                            Load a kit from the shelf to restore the pad bay.
                        </div>
                    </Stack>
                </Row>
            )}
        </Stack>
    );
}

export const ToasterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useToasterPanel(deviceId);
    if (!panel.selectedPad) {
        return <NoPadsFallback panel={panel} />;
    }
    return (
        <div className="@container flex min-h-full min-w-0 flex-col" role="region" aria-label="Toaster controls">
            <PanelHeader panel={panel} hasViews />
            <div className="device-window-content flex flex-1 flex-col gap-[18px] pt-[14px] @min-[936px]:flex-row">
                <PadsColumn panel={panel} />
                <SequenceColumn panel={panel} />
            </div>
            <PanelFooter panel={panel} selectedPad={panel.selectedPad} />
        </div>
    );
};
