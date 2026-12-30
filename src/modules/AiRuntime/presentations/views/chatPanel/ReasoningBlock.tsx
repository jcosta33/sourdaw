import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

export function ReasoningBlock({ reasoning, isStreaming }: { reasoning: string; isStreaming?: boolean }): ReactElement {
    const [expanded, setExpanded] = useState(isStreaming ?? false);
    const prevStreamingRef = useRef(isStreaming);
    const regionId = useId();

    useEffect(() => {
        // Auto-collapse when we finish streaming
        if (prevStreamingRef.current && !isStreaming) {
            setExpanded(false);
        }
        prevStreamingRef.current = isStreaming;
    }, [isStreaming]);

    return (
        <div className="flex w-full flex-col items-start">
            <Button
                variant="bare"
                size="bare"
                type="button"
                onClick={() => setExpanded(!expanded)}
                aria-expanded={expanded}
                aria-controls={regionId}
                aria-label={expanded ? 'Collapse reasoning' : 'Expand reasoning'}
                className={`mt-0.5 -ml-1.5 h-6 gap-[5px] px-[3px] text-[11px] leading-[14px] text-text-tertiary hover:text-text-secondary ${FORCED_EDGE_CLASS_NAME} forced-colors:focus-visible:outline-solid`}
            >
                {expanded ? <ChevronDown className="size-2.5" /> : <ChevronRight className="size-2.5" />}
                Reasoning
            </Button>
            {expanded ? (
                <div
                    id={regionId}
                    role="region"
                    aria-label="Reasoning content"
                    className="mb-2 w-full max-h-[200px] overflow-y-auto whitespace-pre-wrap break-words pl-3 text-[11px] leading-4 text-text-tertiary"
                >
                    {reasoning}
                    {isStreaming ? (
                        <span className="inline-block w-1 h-2.5 bg-text-tertiary ml-1 translate-y-[2px] animate-pulse" />
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}
