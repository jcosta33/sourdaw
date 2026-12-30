import { type ReactElement, useId, useState } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type AnswerEvidenceEntry } from '../../models/PlanningOutcome';

type AnswerEvidenceDisclosureProps = {
    evidence: readonly AnswerEvidenceEntry[];
};

/** Collapsed-by-default list of the tool receipts an answer rests on. */
export const AnswerEvidenceDisclosure = ({ evidence }: AnswerEvidenceDisclosureProps): ReactElement | null => {
    const [expanded, setExpanded] = useState(false);
    const regionId = useId();

    if (evidence.length === 0) {
        return null;
    }

    return (
        <div className="flex w-full flex-col items-start">
            <Button
                variant="bare"
                size="bare"
                type="button"
                onClick={() => setExpanded(!expanded)}
                aria-expanded={expanded}
                aria-controls={regionId}
                className={`-ml-1.5 h-6 gap-[5px] px-[3px] text-[11px] leading-[14px] text-text-tertiary hover:text-text-secondary ${FORCED_EDGE_CLASS_NAME} forced-colors:focus-visible:outline-solid`}
            >
                {expanded ? <ChevronDown className="size-2.5" /> : <ChevronRight className="size-2.5" />}
                <span>Evidence</span>
                <span>{`(${String(evidence.length)})`}</span>
            </Button>
            {expanded ? (
                <ul
                    id={regionId}
                    aria-label="Evidence"
                    className="w-full pl-3 text-xs leading-normal text-text-tertiary"
                >
                    {evidence.map((entry) => (
                        <li key={entry.callId}>
                            <span>{entry.toolName}</span>
                            {`: ${entry.summary}`}
                        </li>
                    ))}
                </ul>
            ) : null}
        </div>
    );
};
