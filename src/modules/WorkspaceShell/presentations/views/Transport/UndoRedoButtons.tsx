import { type ReactElement } from 'react';

import { Undo2, Redo2 } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { undo, redo } from '#/modules/Command/useCases';

type UndoRedoButtonsProps = {
    canUndo: boolean;
    canRedo: boolean;
};

export const UndoRedoButtons = ({ canUndo, canRedo }: UndoRedoButtonsProps): ReactElement => {
    return (
        // The whole group leaves the window's drag region: a key that turns unavailable lets a second click through to it.
        <Row shrink={false} gap={1} className="ml-0.5" role="group" aria-label="Undo/Redo" data-titlebar-no-drag>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="default"
                        size="icon-wide"
                        aria-label="Undo"
                        disabled={!canUndo}
                        onClick={() => void undo()}
                        data-testid="transport-undo"
                    >
                        <Undo2 className="size-4" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Undo (⌘Z)</TooltipContent>
            </Tooltip>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant="default"
                        size="icon-wide"
                        aria-label="Redo"
                        disabled={!canRedo}
                        onClick={() => void redo()}
                        data-testid="transport-redo"
                    >
                        <Redo2 className="size-4" aria-hidden="true" />
                    </Button>
                </TooltipTrigger>
                <TooltipContent>Redo (⌘⇧Z)</TooltipContent>
            </Tooltip>
        </Row>
    );
};
