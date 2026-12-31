import { type MouseEventHandler, type PointerEventHandler, type ReactElement, type ReactNode, useId } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type ShapePointerHandlers = {
    onPointerDown: PointerEventHandler<HTMLDivElement>;
    onPointerMove: PointerEventHandler<HTMLDivElement>;
    onPointerUp: PointerEventHandler<HTMLDivElement>;
    onPointerCancel: PointerEventHandler<HTMLDivElement>;
    onLostPointerCapture?: PointerEventHandler<HTMLDivElement>;
    onDoubleClick?: MouseEventHandler<HTMLDivElement>;
};

type ShapeEditorFrameProps = {
    title: string;
    /** What the info icon beside the title says. */
    tip?: string;
    /** Stands at the right end of the heading. */
    detail?: string;
    pointer: ShapePointerHandlers;
    /** The drawing. It is positioned against the screen, so it never decides the screen's size. */
    children: ReactNode;
};

/** A heading over a recessed screen that takes the rest of the height it is given. */
export const ShapeEditorFrame = ({
    title,
    tip = "Doesn't change the sound yet, and your drawing isn't kept.",
    detail,
    pointer,
    children,
}: ShapeEditorFrameProps): ReactElement => {
    const headingId = useId();

    const pressWithPrimaryButton: ShapePointerHandlers['onPointerDown'] = (event) => {
        if (event.button !== 0) {
            return;
        }
        pointer.onPointerDown(event);
    };

    return (
        <div role="group" aria-labelledby={headingId} className="flex h-full min-h-0 min-w-0 flex-col">
            <div className="flex h-7 shrink-0 items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                    <h3 id={headingId} className="text-[13px] font-medium text-text-secondary">
                        {title}
                    </h3>
                    <DawInfoTip about={title}>{tip}</DawInfoTip>
                </div>
                {detail === undefined ? null : (
                    <span className="text-[11px] tabular-nums text-text-secondary">{detail}</span>
                )}
            </div>
            <div
                data-slot="shape-screen"
                className={cn(
                    'daw-screen relative min-h-0 flex-1 cursor-crosshair select-none overflow-hidden rounded-[3px]',
                    FORCED_EDGE_CLASS_NAME
                )}
                {...pointer}
                onPointerDown={pressWithPrimaryButton}
            >
                {children}
            </div>
        </div>
    );
};
