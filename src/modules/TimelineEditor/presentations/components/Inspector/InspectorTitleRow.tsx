import { type CSSProperties, type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { parseCssColor } from '#/utils/UI/signalInk';

type InspectorTitleRowProps = {
    title: ReactNode;
    /** Names the heading when the title is a control whose own name says more than the heading should. */
    headingName?: string;
    kind?: string;
    color?: string;
    actions?: ReactNode;
};

/**
 * The strip takes its mix from `.track-row-strip`, at the chroma the theme shows. A colour that
 * cannot be read is left out, so the strip draws its own fallback.
 */
function stripColorStyle(color: string | undefined): CSSProperties & { '--track-color-shown'?: string } {
    if (color === undefined || parseCssColor(color) === null) {
        return {};
    }
    return { '--track-color-shown': `oklch(from ${color} l min(c, var(--track-color-max-chroma)) h)` };
}

export const InspectorTitleRow = ({
    title,
    headingName,
    kind,
    color,
    actions,
}: InspectorTitleRowProps): ReactElement => (
    <Row gap={2.5} className="@container">
        <span aria-hidden="true" className="track-row-strip h-4.5 w-0.75 shrink-0" style={stripColorStyle(color)} />
        <h2
            aria-label={headingName}
            className="min-w-0 flex-1 text-base font-medium leading-5 tracking-[-0.01em] text-text-primary"
        >
            {title}
        </h2>
        {kind === undefined ? null : (
            <span className="shrink-0 text-[11px] leading-3.5 text-text-tertiary @max-[8rem]:hidden">{kind}</span>
        )}
        {actions}
    </Row>
);
