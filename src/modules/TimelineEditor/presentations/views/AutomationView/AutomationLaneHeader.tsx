/**
 * Lane header strip — parameter name badge, current value, mode indicators.
 */
import { type ReactElement, type RefObject } from 'react';

import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';

import {
    formatParameterRange,
    formatParameterValue,
    type ParameterDisplayRange,
} from '../../helpers/automationLaneConstants';

type AutomationLaneHeaderProps = {
    parameterName: string;
    parameterId: string;
    parameterUnit?: string;
    parameterRange?: ParameterDisplayRange;
    curveColor: string;
    currentValue: number | null;
    /**
     * Handed to the value badge so the owning row can retarget the readout
     * from its rAF loop without re-rendering the lane's SVG curve.
     */
    currentValueRef?: RefObject<HTMLSpanElement | null>;
    isDrawMode: boolean;
    isYZoomed: boolean;
    viewMin: number;
    viewMax: number;
};

export const AutomationLaneHeader = ({
    parameterName,
    parameterId,
    parameterUnit,
    parameterRange,
    curveColor,
    currentValue,
    currentValueRef,
    isDrawMode,
    isYZoomed,
    viewMin,
    viewMax,
}: AutomationLaneHeaderProps): ReactElement => (
    <Row gap={1.5} className="absolute top-1 left-2 z-10">
        <div className="size-2 rounded-full" style={{ backgroundColor: curveColor }} />
        <DawMicroBadge className="border-border/20 bg-surface-base/90 text-muted-foreground backdrop-blur-sm">
            {parameterName}
        </DawMicroBadge>
        {currentValue !== null ? (
            <DawMicroBadge
                ref={currentValueRef}
                className="border-border/20 bg-surface-base/80 font-mono text-foreground/60"
            >
                {formatParameterValue(currentValue, parameterId, parameterUnit, parameterRange)}
            </DawMicroBadge>
        ) : null}
        {isDrawMode ? (
            <DawMicroBadge tone="peach" className="font-mono text-[var(--color-accent-peach)]/80">
                DRAW
            </DawMicroBadge>
        ) : null}
        {isYZoomed ? (
            <DawMicroBadge tone="cyan" className="font-mono text-[var(--color-accent-cyan)]/80">
                Y:{formatParameterRange(viewMin, viewMax, parameterId, { unit: parameterUnit, parameterRange })}
            </DawMicroBadge>
        ) : null}
    </Row>
);
