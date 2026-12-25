import { type ReactElement } from 'react';

import { DragResizeHandle } from '#/components/ui/DragResizeHandle';

type ResizeHandleProps = {
    direction: 'horizontal' | 'vertical';
    label: string;
    valueNow: number;
    valueMin: number;
    valueMax: number;
    onResize: (delta: number) => void;
    onSetSize: (size: number) => void;
    onResizeEnd?: () => void;
    /**
     * A vertical handle that takes no width: it lies over the right edge of what is left of it, never
     * over the timeline on the right, because bar 1 starts there.
     */
    overlay?: boolean;
};

/**
 * Nothing to see at rest; the handle's look comes back under the pointer or the keyboard. It is never
 * over the timeline, because bar 1 starts there: its 4px lie on the column's 1px edge and 3px of the
 * scrollbar beside it, or of the row's side padding where scrollbars take no room.
 */
const OVERLAY_CLASS =
    'z-30 w-[4px] -ml-[4px] border-x-transparent bg-transparent after:bg-transparent hover:border-x-border-hairline hover:after:bg-border-soft focus-visible:after:bg-border-soft';

export const ResizeHandle = ({
    direction,
    label,
    valueNow,
    valueMin,
    valueMax,
    onResize,
    onSetSize,
    onResizeEnd,
    overlay = false,
}: ResizeHandleProps): ReactElement => (
    <DragResizeHandle
        className={overlay ? OVERLAY_CLASS : undefined}
        direction={direction}
        aria-label={label}
        aria-valuenow={Math.round(valueNow)}
        aria-valuemin={valueMin}
        aria-valuemax={valueMax}
        onResize={onResize}
        onSetSize={onSetSize}
        onResizeEnd={onResizeEnd}
    />
);
