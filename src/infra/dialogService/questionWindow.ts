/**
 * The window of the dialog service's questions, the confirmation and the prompt: 380 wide, over the shared
 * dialog's floor, and never taller than the screen. Its padding leaves out the 1px border, so that text stands
 * 24 from the window's edge.
 */
export const QUESTION_WINDOW =
    'flex max-h-[calc(100dvh-2rem)] w-[380px] flex-col gap-0 px-[23px] pt-[19px] pb-[23px] break-words';

/** The title and what stands under it. A block, so that a long title cannot squeeze the message away. */
export const QUESTION_TEXT = 'min-h-0 overflow-y-auto';

/** Three lines, so that a long name leaves the lines under it on a small screen. The window is still named in full. */
export const QUESTION_TITLE = 'line-clamp-3 leading-6';
