export const focusSetlistRow = (list: HTMLElement | null, index: number): void => {
    list?.querySelectorAll<HTMLElement>('[role="row"]')[index]?.focus();
};

export const focusCurrentSetlistRow = (list: HTMLElement | null): void => {
    list?.querySelector<HTMLElement>('[role="row"][aria-selected="true"]')?.focus();
};
