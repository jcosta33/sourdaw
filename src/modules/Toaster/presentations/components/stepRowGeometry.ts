/** The row names' column, which stays in place while a long pattern scrolls sideways under it. */
export const STEP_NAME_COLUMN_CLASS_NAME = 'sticky left-0 z-[1] w-[108px] shrink-0 bg-(--color-bg-well) pl-1';

/**
 * For the grid's scroller, so that a step scrolled into view is not left under the sticky names (this column's width)
 * or the sticky ruler (its 8px of padding above a 15px row), nor one flush right or below under the frame's 1px line.
 */
export const STEP_SCROLL_PADDING_CLASS_NAME = 'scroll-pl-[108px] scroll-pt-[23px] scroll-pr-px scroll-pb-px';
