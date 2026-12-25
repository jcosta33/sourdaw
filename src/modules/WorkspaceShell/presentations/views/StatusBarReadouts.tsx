import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';

import { toggleCollaborationPanel } from '../../useCases/togglePanel/panelToggles/toggleCollaborationPanel';
import { toggleUndoHistory } from '../../useCases/togglePanel/panelToggles/toggleUndoHistory';
import { describeCollaboration } from '../helpers/describeCollaboration';
import { useCollaborationState } from '../hooks/useCollaborationState';
import { useSelectionLabel } from '../hooks/useSelectionLabel';
import { useUndoState } from '../hooks/useUndoState';

import { StatusBarKey } from './StatusBarKey';

/*
 * Each readout owns the store it shows. A committed action changes the undo step and the selection,
 * and the footer's menus and metric clusters must not render again for it.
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

export const LastActionReadout = ({ className }: { className: string }): ReactElement | null => {
    const { lastAction } = useUndoState();
    if (!lastAction) {
        return null;
    }
    return <span className={className}>Last: {lastAction.label}</span>;
};

/** `onToggle` tells the surface holding the key that the panel was toggled, and whether a pointer pressed it. */
export const UndoHistoryButton = ({ onToggle }: { onToggle: (byPointer: boolean) => void }): ReactElement => {
    const { undoCount } = useUndoState();
    const words = `${String(undoCount)} undo${undoCount !== 1 ? 's' : ''}`;
    return (
        <Button
            variant="row"
            size="sm"
            // As wide as its words, so that the last action stays beside it.
            className="h-7 w-auto"
            onClick={(event) => {
                toggleUndoHistory();
                // A click the keyboard made counts no presses.
                onToggle(event.detail > 0);
            }}
            aria-label={`${words}. Toggle undo history panel`}
            title="Undo history"
        >
            {words}
        </Button>
    );
};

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
