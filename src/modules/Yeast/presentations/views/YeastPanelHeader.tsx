import { type ReactElement } from 'react';

import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Row } from '#/components/layout';

import { dispatchAddYeastProcessor, dispatchRemoveYeastProcessor } from '../helpers/rackActions';

import { YeastChip } from './YeastPanelParts';
import { RACK_TASKS } from './yeastPanelModel';

import type { YeastPanelModel } from './useYeastPanel';

export function YeastPanelHeader({ panel }: { panel: YeastPanelModel }): ReactElement {
    const { state, task, selectTask, arp, enabledCount } = panel;

    return (
        <Row
            as="header"
            align="center"
            justify="between"
            gap={1}
            wrap
            className="yeast-window shrink-0 rounded-lg px-2 py-1"
        >
            <Row align="center" gap={2} className="whitespace-nowrap">
                <h2 className="text-dense font-semibold text-foreground">Rack frame</h2>
                <span className="text-micro text-muted-foreground">
                    {enabledCount}/{state.processors.length} enabled
                </span>
                {state.runtimeError ? (
                    <span
                        role="status"
                        className="text-micro text-[var(--color-state-danger)]"
                        title={state.runtimeError}
                    >
                        Error
                    </span>
                ) : null}
            </Row>
            <Row role="group" aria-label="Rack tasks" gap={1}>
                {RACK_TASKS.map((entry) => (
                    <YeastChip
                        key={entry}
                        choice
                        active={task === entry}
                        className="min-h-6"
                        onClick={() => selectTask(entry)}
                    >
                        {entry}
                    </YeastChip>
                ))}
            </Row>
            <DawPluginToggle
                pressed={arp !== undefined}
                tone="peach"
                shape="soft"
                caps={false}
                className="min-h-6"
                onClick={() => {
                    if (arp) {
                        dispatchRemoveYeastProcessor(arp.id);
                    } else {
                        dispatchAddYeastProcessor('arpeggiator');
                    }
                }}
            >
                {arp ? 'Arp On' : 'Arp Off'}
            </DawPluginToggle>
        </Row>
    );
}
