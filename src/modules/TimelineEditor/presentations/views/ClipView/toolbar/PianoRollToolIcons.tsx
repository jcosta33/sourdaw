import { type ReactElement } from 'react';

function ToolIcon({ path, className = 'size-4' }: { path: string; className?: string }): ReactElement {
    return (
        <svg
            className={className}
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d={path} />
        </svg>
    );
}

export const SelectIcon = (): ReactElement => <ToolIcon path="M9.3 9.5H12.4L4.5 2.5V12.8L6.7 10.7M7.6 9.6 9.4 13.8" />;

export const PaintIcon = (): ReactElement => (
    <ToolIcon path="M13.6 2.4 7.6 8.4M8.7 9.5C9.3 12.6 5.6 14 2.3 13.2 3.9 12.5 3.7 11.4 4.3 10 5.2 8 7.9 7.7 8.7 9.5" />
);

export const ChordIcon = (): ReactElement => (
    <ToolIcon path="M3.6 2.2H12.4V5H3.6ZM3.6 6.6H12.4V9.4H3.6ZM3.6 11H12.4V13.8H3.6Z" />
);

export const LassoIcon = (): ReactElement => (
    <ToolIcon path="M5.4 10C3.4 9.4 2.1 8.2 2.1 6.7 2.1 4.4 4.7 2.8 8 2.8S13.9 4.4 13.9 6.7 11.3 10.5 8 10.5C7.4 10.5 6.8 10.4 6.3 10.3M7.2 10.4A1.5 1.5 0 1 1 5.4 10C5 11.8 5.3 13 6.6 13.9" />
);

export const StepInputIcon = (): ReactElement => <ToolIcon path="M2 12.8H5.4V9.6H8.6V6.4H11.8V3.2H14" />;

export const HorizontalZoomIcon = (): ReactElement => (
    <ToolIcon className="size-3.5 shrink-0" path="M2.4 8H13.6M5 5.1 2.1 8 5 10.9M11 5.1 13.9 8 11 10.9" />
);

export const VerticalZoomIcon = (): ReactElement => (
    <ToolIcon className="size-3.5 shrink-0" path="M8 2.4V13.6M5.1 5 8 2.1 10.9 5M5.1 11 8 13.9 10.9 11" />
);
