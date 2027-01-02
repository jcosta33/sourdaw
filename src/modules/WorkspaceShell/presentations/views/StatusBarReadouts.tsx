import { type ReactElement, type ReactNode } from 'react';

import { NotificationHistory } from '#/infra/dialogService/NotificationHistory';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { cn } from '#/utils/Styles/cn';

import { workspaceStore } from '../../stores/workspaceStore';
import { toggleCollaborationPanel } from '../../useCases/togglePanel/panelToggles/toggleCollaborationPanel';
import { describeCollaboration } from '../helpers/describeCollaboration';
import { useCollaborationState } from '../hooks/useCollaborationState';
import { useSelectionLabel } from '../hooks/useSelectionLabel';

import { StatusBarKey } from './StatusBarKey';

/*
 * Each readout owns the store it shows. A committed action changes the selection, and the footer's
 * menus and metric clusters must not render again for it.
 */

/** Announced, not drawn: the selection is shown on the timeline itself. */
export const SelectionReadout = (): ReactElement => {
    const selectionLabel = useSelectionLabel();
    return (
        <span role="status" className="sr-only" title={selectionLabel}>
            {selectionLabel}
        </span>
    );
};

/** The way into the session's notices. It appears with the first one. */
export const NoticesButton = (): ReactElement => (
    <NotificationHistory
        renderTrigger={(label) => <StatusBarKey className="aria-expanded:text-text-primary">{label}</StatusBarKey>}
    />
);

export const CollaborationButton = (): ReactElement => {
    const state = useCollaborationState();
    const panelOpen = useStoreSelector(workspaceStore, (workspace) => workspace?.collaborationPanelOpen ?? false);
    const words = describeCollaboration(state);
    const isLive = state.connectionStatus === 'connected' && state.peers.some((peer) => peer.isConnected);

    let content: ReactNode = words;
    if (isLive) {
        content = (
            <span>
                <span
                    className="mr-[7px] inline-block size-[5px] rounded-full bg-state-success align-[1px]"
                    aria-hidden="true"
                />
                {words}
            </span>
        );
    }

    return (
        <StatusBarKey
            onClick={toggleCollaborationPanel}
            aria-expanded={panelOpen}
            aria-label={`${words}. Toggle collaboration panel`}
            data-testid="toggle-collaboration"
            title={words}
            className={cn((panelOpen || isLive) && 'text-text-primary')}
        >
            {content}
        </StatusBarKey>
    );
};
