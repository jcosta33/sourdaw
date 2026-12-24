// A pick-one list: the chosen row is pressed into the sheet and its label is bright; the rest sit flat.
export const PICK_ONE_ROW_CLASS_NAMES = {
    selected: 'daw-recess text-choice',
    idle: 'text-choice-idle',
} as const;

// A multi-select list: a selected row is pressed into the sheet. Its lamp comes from the card, in both states.
export const MULTI_SELECT_ROW_CLASS_NAMES = {
    selected: 'daw-recess text-foreground',
    idle: 'text-foreground',
} as const;

export const HOVER_ROW_CLASS_NAME = 'hover:bg-surface-raised/60 hover:text-text-primary';
export const FOCUS_ROW_CLASS_NAME =
    'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';
