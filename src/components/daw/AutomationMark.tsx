import { type ReactElement } from 'react';

type AutomationMarkProps = {
    /** The size, and whatever places and colours it; the line takes the text colour. */
    className: string;
    /** In the mark's 24-unit box, so it thins as the mark is drawn smaller. */
    strokeWidth: number;
    'data-testid'?: string;
};

/** The app's sign for automation: a line through its breakpoints. */
export const AutomationMark = ({
    className,
    strokeWidth,
    'data-testid': testId,
}: AutomationMarkProps): ReactElement => (
    <svg
        viewBox="0 0 24 24"
        className={className}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        data-testid={testId}
    >
        <path d="M3 17l6-8 5 5 7-9" />
    </svg>
);
