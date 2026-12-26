// Which kind of list a row belongs to. `none` is a row that starts or opens something (add, launch, navigate):
// it is never chosen, so its name stays bright and nothing is pressed. Only `pick-one` and `multi-select` mark
// a real choice.
export type RowSelection = 'none' | 'pick-one' | 'multi-select';

// A row is chosen only where the user chooses, so `active` needs a selection kind to say which kind of choice it is.
export type RowChoice =
    { selection?: 'none'; active?: never } | { selection: Exclude<RowSelection, 'none'>; active?: boolean };

// A plain row: the name is bright text, as bright as the card's own labels, and it is never pressed.
const PLAIN_ROW_CLASS_NAMES = {
    selected: 'text-foreground',
    idle: 'text-foreground',
} as const;

// A pick-one list: the chosen row lies flat with a quiet fill and its label is bright; the rest have no fill.
// Forced colours draw the chosen row's Highlight foot over it; an idle row is left as it is.
export const PICK_ONE_ROW_CLASS_NAMES = {
    selected: 'bg-choice-fill daw-forced-on text-choice',
    idle: 'text-choice-idle',
} as const;

// A multi-select list: a selected row lies flat with the same quiet fill. Its lamp or tick comes from the card.
export const MULTI_SELECT_ROW_CLASS_NAMES = {
    selected: 'bg-choice-fill daw-forced-on text-foreground',
    idle: 'text-foreground',
} as const;

// A selected row in a listbox whose keyboard cursor paints its own ground: the leading line stays where the
// cursor's ground covers the fill.
export const CURSOR_LIST_SELECTED_ROW_CLASS_NAME = `${MULTI_SELECT_ROW_CLASS_NAMES.selected} shadow-[inset_2px_0_0_var(--color-lit)]`;

export const ROW_SELECTION_CLASS_NAMES = {
    none: PLAIN_ROW_CLASS_NAMES,
    'pick-one': PICK_ONE_ROW_CLASS_NAMES,
    'multi-select': MULTI_SELECT_ROW_CLASS_NAMES,
} as const;

export const HOVER_ROW_CLASS_NAME = 'hover:bg-surface-raised/60 hover:text-text-primary';
// An unchosen choice row on hover: half the chosen fill and a brighter (dark) or darker (light) label.
export const CHOICE_HOVER_CLASS_NAME = 'hover:bg-choice-fill-hover hover:text-choice';

export const hoverRowClassName = (selection: RowSelection): string =>
    selection === 'none' ? HOVER_ROW_CLASS_NAME : CHOICE_HOVER_CLASS_NAME;
export const FOCUS_ROW_CLASS_NAME =
    'focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-ring';
