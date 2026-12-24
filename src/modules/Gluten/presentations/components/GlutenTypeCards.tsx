import { type ReactElement, useId } from 'react';

import { PICK_ONE_ROW_CLASS_NAMES } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { KEY_GROUP_LINE_CLASS_NAME } from '#/utils/Styles/keyGroupLine';

import { type GlutenTopology } from '../../models/GlutenPatch';
import { TOPOLOGIES, TOPOLOGY_META } from '../helpers/glutenTypeAndStyle';

/** The compressor types as cards, four across where each description fits two lines and two by two below that. */
export const GlutenTypeCards = ({
    chosen,
    onChoose,
}: {
    chosen: GlutenTopology;
    onChoose: (topology: GlutenTopology) => void;
}): ReactElement => {
    const idPrefix = useId();

    return (
        <div
            role="group"
            aria-label="Primary topology"
            // Equal rows, so the cards stay one height when two by two and one description takes two lines.
            className={cn('grid auto-rows-fr grid-cols-2 gap-0.5 @[33rem]:grid-cols-4', KEY_GROUP_LINE_CLASS_NAME)}
        >
            {TOPOLOGIES.map((topology) => {
                const meta = TOPOLOGY_META[topology];
                const active = chosen === topology;
                const descriptionId = `${idPrefix}-${topology}`;
                return (
                    <button
                        key={topology}
                        type="button"
                        aria-label={meta.label}
                        aria-describedby={descriptionId}
                        aria-pressed={active}
                        title={meta.detail}
                        onClick={() => onChoose(topology)}
                        className={cn(
                            'flex min-w-0 cursor-pointer flex-col items-start gap-1 px-[11px] py-2.5 text-left select-none',
                            // Four across they are a set height, with room for two lines.
                            '@[33rem]:min-h-20 @[33rem]:pt-[9px] @[33rem]:pb-1.5',
                            'focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-ring',
                            active
                                ? PICK_ONE_ROW_CLASS_NAMES.selected
                                : cn(PICK_ONE_ROW_CLASS_NAMES.idle, 'group hover:bg-choice-fill-hover')
                        )}
                    >
                        {/* Hover brightens the name alone, so a description never outshines the chosen card's. */}
                        <span className="text-sm leading-[18px] font-[450] group-hover:text-choice">{meta.label}</span>
                        <span
                            id={descriptionId}
                            className={cn('text-[11px] leading-[14px]', active && 'text-text-secondary')}
                        >
                            {meta.description}
                        </span>
                    </button>
                );
            })}
        </div>
    );
};
