/** 18px of sections below the 3px of empty slot at the header's top. */
export const ARRANGEMENT_BAR_HEIGHT = 21;

/** What the section row takes of the arrange view's header: nothing until the project has a section. */
export const getArrangementBarHeight = (sectionCount: number): number =>
    sectionCount > 0 ? ARRANGEMENT_BAR_HEIGHT : 0;
