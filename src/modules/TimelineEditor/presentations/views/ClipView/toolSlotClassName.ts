import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

/** The recessed look of a value chosen from the editor's tool row. */
export const TOOL_SLOT_CLASS_NAME = cn(
    'daw-recess relative flex h-[26px] justify-start gap-1.5 rounded-sm pr-1.5 pl-[9px] text-text-primary',
    FORCED_EDGE_CLASS_NAME,
    // The kit button sets no outline style on focus, which the focused edge's width would inherit.
    'forced-colors:focus-visible:outline-solid'
);
