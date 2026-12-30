export const focusSetlistRow = (list: HTMLElement | null, index: number): void => {
    list?.querySelectorAll<HTMLElement>('[role="row"]')[index]?.focus();
};
