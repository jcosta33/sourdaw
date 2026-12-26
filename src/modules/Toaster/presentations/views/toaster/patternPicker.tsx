import { type ReactElement } from 'react';

import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';

import { type ToasterPanelModel } from './useToasterPanel';

/** The pattern being edited, between the keys that step to its neighbours. */
export const PatternPicker = ({ panel }: { panel: ToasterPanelModel }): ReactElement => {
    const { patterns, activePatternId } = panel.state.kit;
    const activeIndex = patterns.findIndex((pattern) => pattern.id === activePatternId);

    function step(offset: number): void {
        const next = patterns[(activeIndex + offset + patterns.length) % patterns.length];
        if (next) {
            void panel.onSelectPattern(next.id);
        }
    }

    return (
        <div role="group" aria-label="Active pattern" data-pattern-picker="" className="flex shrink-0">
            <DevicePresetSlot
                width="compact"
                name={panel.activePattern?.name ?? 'A1'}
                previousLabel="Previous pattern"
                nextLabel="Next pattern"
                disabled={patterns.length < 2}
                onPrevious={() => step(-1)}
                onNext={() => step(1)}
                choices={{
                    label: 'choose pattern',
                    items: patterns,
                    chosenId: activePatternId,
                    onChoose: (id) => {
                        void panel.onSelectPattern(id);
                    },
                }}
            />
        </div>
    );
};
