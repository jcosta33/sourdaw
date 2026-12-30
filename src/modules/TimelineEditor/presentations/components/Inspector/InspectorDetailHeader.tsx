import { type ReactElement, type ReactNode } from 'react';

import { ChevronLeft } from 'lucide-react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { InspectorTitleRow } from './InspectorTitleRow';

type InspectorDetailHeaderProps = {
    title: ReactNode;
    onBack: () => void;
    backLabel: string;
    /** The track the back line leads to. */
    parentName?: string;
    kind?: string;
    color?: string;
    actions?: ReactNode;
};

export const InspectorDetailHeader = ({
    title,
    onBack,
    backLabel,
    parentName,
    kind,
    color,
    actions,
}: InspectorDetailHeaderProps): ReactElement => (
    <Stack gap={2} align="start">
        {/* The 20px target lies on the 16px line it is drawn on, and its ring clears the last letter. */}
        <Button
            variant="bare"
            size="bare"
            className="-my-0.5 -ml-1 h-5 max-w-full gap-[5px] rounded-micro pr-1 text-[11px] leading-4 text-text-tertiary hover:text-text-primary"
            onClick={onBack}
            aria-label={parentName === undefined ? backLabel : `${backLabel} ${parentName}`}
        >
            <ChevronLeft aria-hidden="true" className="size-3" />
            <span className="truncate">{parentName}</span>
        </Button>
        <div className="w-full">
            <InspectorTitleRow title={title} kind={kind} color={color} actions={actions} />
        </div>
    </Stack>
);
