import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { ChevronDown, ChevronRight } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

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
        <Button
            variant="bare"
            size="bare"
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            aria-controls={regionId}
            aria-label={expanded ? 'Collapse reasoning' : 'Expand reasoning'}
            className="flex flex-col w-full max-w-[92%] mb-1 text-left"
        >
            <Row
                gap={1}
                className="text-[9px] text-muted-foreground/50 hover:text-muted-foreground/70 transition-colors"
            >
                {expanded ? <ChevronDown className="size-2.5" /> : <ChevronRight className="size-2.5" />}
                <span className="font-medium">Reasoning</span>
                {!expanded ? (
                    <span className="truncate max-w-[200px] opacity-50">{reasoning.slice(0, 60)}...</span>
                ) : null}
            </Row>
            {expanded ? (
                <div
                    id={regionId}
                    role="region"
                    aria-label="Reasoning content"
                    className="mt-1 px-2 py-1.5 rounded bg-surface-inset/50 border border-border/20 text-[9px] text-muted-foreground/40 leading-relaxed whitespace-pre-wrap max-h-[200px] overflow-y-auto w-full"
                >
                    {reasoning}
                    {isStreaming ? (
                        <span className="inline-block w-1 h-2.5 bg-muted-foreground/40 ml-1 translate-y-[2px] animate-pulse" />
                    ) : null}
                </div>
            ) : null}
        </Button>
    );
}
