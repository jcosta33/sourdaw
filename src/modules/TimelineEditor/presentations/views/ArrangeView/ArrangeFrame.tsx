import { type ReactElement, type ReactNode, type Ref } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { ARRANGE_FRAME_PADDING } from '../arrangementLayout';

type ArrangeFrameProps = {
    ref?: Ref<HTMLDivElement>;
    className?: string;
    children: ReactNode;
};

/** The plate and the well the arrangement is set in; `ref` and `className` reach the row inside the well. */
export const ArrangeFrame = ({ ref, className, children }: ArrangeFrameProps): ReactElement => (
    <Row
        align="stretch"
        className="h-full rounded-[6px] bg-[linear-gradient(180deg,var(--surface-plate-top),var(--surface-base))] shadow-[inset_0_0_0_1px_var(--color-edge-sheet)]"
        style={{ padding: ARRANGE_FRAME_PADDING }}
    >
        <Row
            align="stretch"
            className={cn('min-w-0 flex-1 overflow-hidden rounded-md bg-bg-recess shadow-(--shadow-recess)', className)}
            ref={ref}
        >
            {children}
        </Row>
    </Row>
);
