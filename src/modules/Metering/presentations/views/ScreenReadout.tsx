/**
 * One label-and-value line inside a dark instrument screen: label left, value right in the mono face.
 * It takes no styling props, so the screen colour and caption size stay the same wherever it is used.
 */
import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';

type ScreenReadoutProps = {
    label: ReactNode;
    value: ReactNode;
};

export const ScreenReadout = ({ label, value }: ScreenReadoutProps): ReactElement => (
    <Row justify="between" gap={1} className="w-full shrink-0 px-1 pb-0.5">
        <span className="text-caption tracking-wider text-[var(--color-screen-label)] uppercase">{label}</span>
        <span className="text-caption font-mono text-[var(--color-screen-label)]">{value}</span>
    </Row>
);
