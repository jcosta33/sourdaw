import { type ReactElement } from 'react';

import { NotificationHistory } from '#/infra/dialogService/NotificationHistory';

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
    const words = describeCollaboration(useCollaborationState());
    return (
        <StatusBarKey
            onClick={toggleCollaborationPanel}
            aria-label={`${words}. Toggle collaboration panel`}
            data-testid="toggle-collaboration"
            title={words}
        >
            {words}
        </StatusBarKey>
    );
};
