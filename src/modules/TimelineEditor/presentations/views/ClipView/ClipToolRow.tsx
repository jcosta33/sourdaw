import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';

type ClipToolRowProps = {
    /** The clip the editor is on, at the left end. */
    slot: ReactNode;
    /** The open editor's own controls, each 26px high. */
    children?: ReactNode;
};

export const ClipToolRow = ({ slot, children }: ClipToolRowProps): ReactElement => (
    <Row
        role="toolbar"
        aria-label="Clip editor tools"
        gap={3}
        shrink={false}
        className="relative h-[38px] px-1.5 whitespace-nowrap"
    >
        {slot}
        {children}
    </Row>
);
