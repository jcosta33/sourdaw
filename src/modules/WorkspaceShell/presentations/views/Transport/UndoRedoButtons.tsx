import { type ReactElement } from 'react';

import { Undo2, Redo2 } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { UndoHistoryPanel } from '#/modules/Command/presentations/views';
import { executeUserRedo, executeUserUndo } from '#/modules/Command/useCases';

import { useUndoHistoryGestures } from '../../hooks/useUndoHistoryGestures';
import { useUndoState } from '../../hooks/useUndoState';

type UndoRedoButtonsProps = {
    canUndo: boolean;
    canRedo: boolean;
};

/** Mounted with the tooltip, so the keys do not follow the history growing. */
const LastStep = (): ReactElement | null => {
    const { lastAction } = useUndoState();
    if (!lastAction) {
        return null;
    }
    return <span className="block">Last: {lastAction.label}</span>;
};

export const UndoRedoButtons = ({ canUndo, canRedo }: UndoRedoButtonsProps): ReactElement => {
    const { keyHandlers, consumeHold } = useUndoHistoryGestures();

    return (
        // The history opens beside the keys' group, not inside it, so a press or a menu key in it is not the keys'.
        <div className="relative ml-1.5 shrink-0">
            {/* The whole group leaves the window's drag region: a key that turns unavailable lets a second click through to it. */}
            <Row shrink={false} gap={1} role="group" aria-label="Undo/Redo" data-titlebar-no-drag {...keyHandlers}>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="default"
                            size="icon-wide"
                            aria-label="Undo"
                            disabled={!canUndo}
                            onClick={(event) => {
                                if (!consumeHold(event)) {
                                    void executeUserUndo();
                                }
                            }}
                            data-testid="transport-undo"
                            data-history-key="undo"
                        >
                            <Undo2 className="size-4" aria-hidden="true" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                        <span className="block">Undo (⌘Z)</span>
                        <LastStep />
                    </TooltipContent>
                </Tooltip>
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="default"
                            size="icon-wide"
                            aria-label="Redo"
                            disabled={!canRedo}
                            onClick={(event) => {
                                if (!consumeHold(event)) {
                                    void executeUserRedo();
                                }
                            }}
                            data-testid="transport-redo"
                            data-history-key="redo"
                        >
                            <Redo2 className="size-4" aria-hidden="true" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>Redo (⌘⇧Z)</TooltipContent>
                </Tooltip>
            </Row>
            <UndoHistoryPanel />
        </div>
    );
};
