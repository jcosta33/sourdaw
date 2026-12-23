/**
 * One line inside a dark instrument screen: the value in the mono face, with an optional label to its left.
 * Without a label the value is centred. It takes no styling props, so the screen colour and caption size stay
 * the same wherever it is used.
 */
import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';

type ScreenReadoutProps = {
    label?: ReactNode;
    value: ReactNode;
};

export const ScreenReadout = ({ label, value }: ScreenReadoutProps): ReactElement => {
    const valueText = (
        <span className="text-caption font-mono whitespace-nowrap text-[var(--color-screen-label)]">{value}</span>
    );
    if (label === undefined) {
        return (
            <Row justify="center" className="w-full shrink-0 px-1 pb-0.5">
                {valueText}
            </Row>
        );
    }
    return (
        <Row wrap justify="between" gap={1} className="w-full shrink-0 px-1 pb-0.5">
            <span className="text-caption tracking-wider text-[var(--color-screen-label)] uppercase">{label}</span>
            {valueText}
        </Row>
    );
};
