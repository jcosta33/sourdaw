/*
 * A shell resize handle is the gap between two plates: it shows the backdrop at rest and draws its
 * edges and groove only under the pointer or keyboard focus.
 */
const RESTING_AS_GAP =
    'border-transparent bg-transparent after:bg-transparent hover:border-border-hairline hover:after:bg-border-soft focus-visible:border-border-hairline focus-visible:after:bg-border-soft';

export const SHELL_COLUMN_HANDLE_CLASS_NAME = `w-[6px] ${RESTING_AS_GAP}`;

export const SHELL_ROW_HANDLE_CLASS_NAME = `h-[6px] ${RESTING_AS_GAP}`;
