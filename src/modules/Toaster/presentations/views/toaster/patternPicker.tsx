import { type ReactElement } from 'react';

import { ChevronLeft, ChevronRight } from 'lucide-react';

import { Button } from '#/components/ui/button';

import { type ToasterPanelModel } from './useToasterPanel';

const KEY_CLASS_NAME =
    'grid h-6 w-[26px] shrink-0 place-items-center rounded-micro text-text-tertiary hover:text-text-primary';

/** The pattern being edited, between the keys that step to its neighbours. */
export const PatternPicker = ({ panel }: { panel: ToasterPanelModel }): ReactElement => {
    const { patterns, activePatternId } = panel.state.kit;
    const activeIndex = patterns.findIndex((pattern) => pattern.id === activePatternId);
    const name = panel.activePattern?.name ?? 'A1';

    function step(offset: number): void {
        const next = patterns[(activeIndex + offset + patterns.length) % patterns.length];
        if (next) {
            void panel.onSelectPattern(next.id);
        }
    }

    return (
        <div
            role="group"
            aria-label="Active pattern"
            data-pattern-picker=""
            className="daw-recess flex h-7 w-32 shrink-0 items-center rounded-sm px-0.5"
        >
            <Button
                type="button"
                variant="bare"
                size="bare"
                className={KEY_CLASS_NAME}
                aria-label="Previous pattern"
                disabled={patterns.length < 2}
                onClick={() => step(-1)}
            >
                <ChevronLeft aria-hidden="true" className="size-3.5" />
            </Button>
            <span
                aria-live="polite"
                title={name}
                className="min-w-0 flex-1 truncate text-center text-xs leading-7 font-[450] text-text-primary"
            >
                {name}
            </span>
            <Button
                type="button"
                variant="bare"
                size="bare"
                className={KEY_CLASS_NAME}
                aria-label="Next pattern"
                disabled={patterns.length < 2}
                onClick={() => step(1)}
            >
                <ChevronRight aria-hidden="true" className="size-3.5" />
            </Button>
        </div>
    );
};
