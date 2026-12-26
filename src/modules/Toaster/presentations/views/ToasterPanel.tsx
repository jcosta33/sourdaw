import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { closeKitsOnEscape } from './toaster/kitsKey';
import { PadsColumn } from './toaster/padsColumn';
import { PanelFooter } from './toaster/panelFooter';
import { PanelHeader } from './toaster/panelHeader';
import { SequenceColumn } from './toaster/sequenceColumn';
import { useToasterPanel } from './toaster/useToasterPanel';

export const ToasterPanel = ({ deviceId }: { deviceId: string }): ReactElement => {
    const panel = useToasterPanel(deviceId);
    const selectedPad = panel.selectedPad;
    // A kit without pads keeps this root, header and sequence column, so choosing a kit there loses no focus.
    return (
        <div
            className={cn(
                '@container flex min-w-0 flex-col outline-none',
                selectedPad ? 'min-h-full' : 'device-window-content h-full min-h-0 py-4'
            )}
            role="region"
            aria-label="Toaster controls"
            // A press on blank space leaves the focus in the panel, where Escape can reach the kit list.
            tabIndex={-1}
            onKeyDown={(event) => closeKitsOnEscape(event, panel)}
        >
            <PanelHeader panel={panel} hasViews={selectedPad !== undefined} />
            <div
                className={cn(
                    'flex flex-1 flex-col',
                    selectedPad
                        ? 'device-window-content gap-[18px] pt-[14px] @min-[936px]:flex-row @min-[936px]:gap-2.5'
                        : 'min-h-0'
                )}
            >
                {selectedPad ? <PadsColumn panel={panel} /> : null}
                <SequenceColumn panel={panel} />
            </div>
            {selectedPad ? <PanelFooter panel={panel} selectedPad={selectedPad} /> : null}
        </div>
    );
};
