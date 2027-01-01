import { type ReactElement, type ReactNode, useLayoutEffect, useState } from 'react';

/** The keys that scroll a focused region. The window behind has shortcuts on them, so they go no further. */
const SCROLL_KEYS = new Set([
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'End',
    'Home',
    'PageDown',
    'PageUp',
    ' ',
]);

type QuestionTextProps = {
    /** The request shown, whose text is measured anew. */
    requestId: string;
    children: ReactNode;
};

/**
 * The title of a question and what stands under it: a block, so that a long title cannot squeeze the message
 * away. It scrolls when the window has no room for it, and only then is it a stop for Tab, so that the keyboard
 * can read the rest.
 */
export const QuestionText = ({ requestId, children }: QuestionTextProps): ReactElement => {
    const [block, setBlock] = useState<HTMLDivElement | null>(null);
    const [overflows, setOverflows] = useState(false);
    const [focused, setFocused] = useState(false);
    // A window that grows round a focused block must not drop the keyboard to the page behind.
    const reachable = overflows || focused;

    useLayoutEffect(() => {
        if (block === null) {
            return undefined;
        }
        const measure = (): void => setOverflows(block.scrollHeight > block.clientHeight);
        const observer = new ResizeObserver(measure);
        // The children too: the text can grow while the block keeps its size.
        for (const element of [block, ...block.children]) {
            observer.observe(element);
        }
        return () => observer.disconnect();
    }, [block, requestId]);

    return (
        <div
            ref={setBlock}
            className="min-h-0 overflow-y-auto focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring"
            tabIndex={reachable ? 0 : undefined}
            role={reachable ? 'region' : undefined}
            aria-label={reachable ? 'Details' : undefined}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(event) => {
                if (SCROLL_KEYS.has(event.key)) {
                    event.stopPropagation();
                }
            }}
        >
            {children}
        </div>
    );
};
