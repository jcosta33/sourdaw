import { type ReactElement, useRef } from 'react';

import { Row } from '#/components/layout';

import { MeterScale } from '../components/Transport/OutputMeter';
import { createMasterLevelPainter } from '../helpers/masterLevelPainters';
import { useMasterLevel } from '../hooks/useMasterLevel';

/** The status bar's master output, for the widths where the transport bar has no meter. */
export const StatusBarMasterOutput = (): ReactElement => {
    const scaleRef = useRef<HTMLDivElement>(null);
    const textRef = useRef<HTMLSpanElement>(null);
    useMasterLevel(scaleRef, textRef, createMasterLevelPainter);

    return (
        // One item, so that a line never breaks between the word, the meter and the figure.
        <Row aria-hidden="true" gap={2} shrink={false} className="h-5">
            <span className="@max-[770px]:hidden">Output</span>
            <MeterScale ref={scaleRef} size="status" className="w-[72px] @max-[770px]:hidden" />
            <span
                ref={textRef}
                data-testid="status-level"
                // The word "Output" leaves a narrow bar, so the figure names itself on hover.
                title="Output level"
                className="w-[9ch] text-right"
            >
                {/* Before the first meter tick, no output level has been measured. */}
                n/a
            </span>
        </Row>
    );
};
