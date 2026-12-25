import { type ComponentProps, type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/UI/forcedColourEdge';
import { HEADER_ITEM_PROPS } from '#/utils/UI/keepFocusOnPress';
import { signalColorStyle } from '#/utils/UI/signalTintStyle';

import { type ArrangementSection } from '../../models/Marker';

import { type NameFieldPlace, SectionNameField } from './SectionNameField';
import { type NameEditEnding } from './useItemFocusRecovery';

const NAME_FIELD_MIN_WIDTH = 144;

/**
 * Where the name field of a box narrower than it stands: the minimum wide and inside the view, counted
 * from the box. Null when the box is wide enough to hold it.
 */
const placeWidenedNameField = (left: number, width: number, viewWidth: number): NameFieldPlace | null => {
    if (width >= NAME_FIELD_MIN_WIDTH) {
        return null;
    }
    const fieldWidth = Math.min(NAME_FIELD_MIN_WIDTH, viewWidth);
    const fieldLeft = Math.max(0, Math.min(left, viewWidth - fieldWidth));
    return { left: fieldLeft - left, width: fieldWidth };
};

/**
 * The box clips what reaches outside it, so the ring is inset and the forced-colours outlines are drawn
 * inwards: the resting edge as much as the focused one.
 */
const SECTION_BUTTON_CLASS = cn(
    'absolute inset-0 flex cursor-[inherit] items-start border-0 bg-transparent p-0 text-left',
    'outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring',
    'forced-colors:-outline-offset-1 focus-visible:-outline-offset-2',
    FORCED_EDGE_CLASS_NAME
);

/** A square box whose tint, text and top line are all mixed from the section's colour. */
const SECTION_CLASS =
    'absolute bottom-0 top-[3px] items-start overflow-hidden text-[color:color-mix(in_oklab,var(--signal)_30%,var(--color-timeline-section-ink))] bg-[linear-gradient(180deg,color-mix(in_oklab,var(--signal)_26%,var(--color-timeline-section-base)),var(--color-timeline-section-base))] shadow-[inset_0_1.5px_color-mix(in_oklab,var(--signal)_var(--timeline-section-line-mix),var(--color-timeline-section-line))]';

type SectionBarItemProps = {
    section: ArrangementSection;
    color: string;
    /** Where the box stands in the bar, already cut to the view. */
    left: number;
    width: number;
    viewWidth: number;
    isStartInView: boolean;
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
    onNameDone: (name: string | null, ending: NameEditEnding) => void;
};

export const SectionBarItem = ({
    section,
    color,
    left,
    width,
    viewWidth,
    isStartInView,
    isEndInView,
    isDragged,
    cursor,
    isNaming,
    boxProps,
    buttonProps,
    onNameFocus,
    onNameDone,
}: SectionBarItemProps): ReactElement => {
    const widened = isNaming ? placeWidenedNameField(left, width, viewWidth) : null;

    return (
        <Row
            className={cn(SECTION_CLASS, widened && 'z-10 overflow-visible')}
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
                <SectionNameField name={section.name} widened={widened} onFocus={onNameFocus} onDone={onNameDone} />
            ) : (
                <button type="button" className={SECTION_BUTTON_CLASS} {...buttonProps} {...HEADER_ITEM_PROPS}>
                    <span className="min-w-0 truncate px-[7px] pt-px text-[11px] font-medium leading-[17px]">
                        {section.name}
                    </span>
                </button>
            )}
            {/* Resize handle visuals, over the button. */}
            {isStartInView ? (
                <div
                    data-testid="section-resize-start"
                    className="absolute left-0 top-0 bottom-0 w-[3px] hover:bg-text-primary/20 transition-colors"
                    style={{ cursor: 'col-resize' }}
                />
            ) : null}
            {isEndInView ? (
                <div
                    data-testid="section-resize-end"
                    className="absolute right-0 top-0 bottom-0 w-[3px] hover:bg-text-primary/20 transition-colors"
                    style={{ cursor: 'col-resize' }}
                />
            ) : null}
        </Row>
    );
};
