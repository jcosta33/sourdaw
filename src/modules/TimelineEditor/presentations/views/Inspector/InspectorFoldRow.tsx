import { type ReactElement, type ReactNode, useId, useState } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { claimRemoveKey } from './claimRemoveKey';

type InspectorFoldRowProps = {
    name: string;
    /** What the row holds, written at its right edge. */
    value?: string;
    /** Opens the row each time it turns true. The row can still be closed afterwards. */
    needsAttention?: boolean;
    /** For a caller that keeps the open state for longer than the row is mounted. */
    disclosure?: { expanded: boolean; onExpandedChange: (expanded: boolean) => void };
    /** Keys that act on the content, shown above it. */
    actions?: ReactNode;
    children: ReactNode;
};

function useRowExpansion(needsAttention: boolean): [boolean, (expanded: boolean) => void] {
    const [expanded, setExpanded] = useState(needsAttention);
    const [neededAttention, setNeededAttention] = useState(needsAttention);

    if (needsAttention !== neededAttention) {
        setNeededAttention(needsAttention);
        if (needsAttention) {
            setExpanded(true);
        }
    }

    return [expanded, setExpanded];
}

export const InspectorFoldRow = ({
    name,
    value,
    needsAttention = false,
    disclosure,
    actions,
    children,
}: InspectorFoldRowProps): ReactElement => {
    const contentId = useId();
    const [ownExpanded, setOwnExpanded] = useRowExpansion(needsAttention);
    const expanded = disclosure?.expanded ?? ownExpanded;
    const setExpanded = disclosure?.onExpandedChange ?? setOwnExpanded;
    const Chevron = expanded ? ChevronDown : ChevronRight;

    return (
        <div>
            <Button
                variant="bare"
                size="bare"
                type="button"
                data-fold-row=""
                className="flex h-6.5 w-full items-center justify-start gap-[7px] rounded-sm font-normal focus-visible:ring-inset"
                aria-expanded={expanded}
                aria-controls={contentId}
                onKeyDown={claimRemoveKey}
                onClick={() => setExpanded(!expanded)}
            >
                <span aria-hidden="true" className="flex w-2.5 shrink-0 justify-center">
                    <Chevron className="size-2.5 text-text-tertiary" />
                </span>
                <span className="shrink-0 text-xs text-text-secondary">{name}</span>{' '}
                {value === undefined ? null : (
                    <span className="ml-auto min-w-0 truncate text-[11px] text-text-tertiary">{value}</span>
                )}
            </Button>
            <div id={contentId} hidden={!expanded}>
                {expanded ? (
                    <div className="pt-1 pb-3">
                        {actions === undefined ? null : (
                            <Row justify="end" className="mb-1 -mr-[6.5px]">
                                {actions}
                            </Row>
                        )}
                        {children}
                    </div>
                ) : null}
            </div>
        </div>
    );
};
