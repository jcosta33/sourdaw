import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';

type DawMiniSectionHeaderProps = ClosedProps<HTMLAttributes<HTMLDivElement>> & {
    label: ReactNode;
    showSeam?: boolean;
};

export const DawMiniSectionHeader = ({ label, showSeam = true, ...props }: DawMiniSectionHeaderProps): ReactElement => (
    <div {...props} className="w-full space-y-0.5">
        {showSeam ? <div className="daw-seam my-1 h-px" /> : null}
        <div className="block text-center text-caption font-medium text-text-tertiary">{label}</div>
    </div>
);
