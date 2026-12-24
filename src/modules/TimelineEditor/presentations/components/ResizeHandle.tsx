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
    /** A vertical handle that takes no width: it lies over the edge between its neighbours. */
    overlay?: boolean;
};

/**
 * Nothing to see at rest; the handle's look comes back under the pointer or the keyboard. Its margins
 * sum to its 5px width, and it straddles the edge so that it covers little of the scrollbar there.
 */
const OVERLAY_CLASS =
    'z-30 -ml-[2px] -mr-[3px] border-x-transparent bg-transparent after:bg-transparent hover:border-x-border-hairline hover:after:bg-border-soft focus-visible:after:bg-border-soft';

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
