import { type ComponentProps, type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { HEADER_ITEM_PROPS } from '#/utils/UI/keepFocusOnPress';
import { signalColorStyle } from '#/utils/UI/signalTintStyle';

import { type ArrangementSection } from '../../models/Marker';

import { SectionNameField } from './SectionNameField';

/** A square box whose tint, text and top line are all mixed from the section's colour. */
const SECTION_CLASS =
    'absolute bottom-0 top-[3px] items-start overflow-hidden text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-timeline-section-ink))] bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--color-timeline-section-base)),var(--color-timeline-section-base))] shadow-[inset_0_1.5px_color-mix(in_oklab,var(--signal)_var(--timeline-section-line-mix),var(--color-timeline-section-line))]';

type SectionBarItemProps = {
    section: ArrangementSection;
    color: string;
    /** Where the box stands in the bar, already cut to the view. */
    left: number;
    width: number;
    isEndInView: boolean;
    isDragged: boolean;
    cursor: string;
    isNaming: boolean;
    boxProps: Pick<
        ComponentProps<'div'>,
        'onMouseDown' | 'onMouseMove' | 'onMouseLeave' | 'onDoubleClick' | 'onPointerDown'
    >;
    buttonProps: Pick<ComponentProps<'button'>, 'ref' | 'tabIndex' | 'aria-label' | 'onFocus' | 'onBlur' | 'onKeyDown'>;
    onNameFocus: () => void;
    onNameDone: (name: string | null, returnFocus: boolean) => void;
};

export const SectionBarItem = ({
    section,
    color,
    left,
    width,
    isEndInView,
    isDragged,
    cursor,
    isNaming,
    boxProps,
    buttonProps,
    onNameFocus,
    onNameDone,
}: SectionBarItemProps): ReactElement => (
    <Row
        className={SECTION_CLASS}
        style={{
            ...signalColorStyle(color),
            left,
            width,
            cursor,
            opacity: isDragged ? 0.7 : 1,
            transition: isDragged ? 'none' : undefined,
        }}
        title={section.name}
        data-section-id={section.id}
        {...boxProps}
    >
        {isNaming ? (
            <SectionNameField name={section.name} onFocus={onNameFocus} onDone={onNameDone} />
        ) : (
            // The ring is inset, since the box clips whatever reaches outside it.
            <button
                type="button"
                className="absolute inset-0 flex cursor-[inherit] items-start border-0 bg-transparent p-0 text-left outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-border-focus/70"
                {...buttonProps}
                {...HEADER_ITEM_PROPS}
            >
                <span className="min-w-0 truncate px-[7px] pt-px text-[11px] font-medium leading-[17px]">
                    {section.name}
                </span>
            </button>
        )}
        {/* Resize handle visuals, over the button. */}
        <div
            className="absolute left-0 top-0 bottom-0 w-[3px] hover:bg-text-primary/20 transition-colors"
            style={{ cursor: 'col-resize' }}
        />
        {isEndInView ? (
            <div
                className="absolute right-0 top-0 bottom-0 w-[3px] hover:bg-text-primary/20 transition-colors"
                style={{ cursor: 'col-resize' }}
            />
        ) : null}
    </Row>
);
