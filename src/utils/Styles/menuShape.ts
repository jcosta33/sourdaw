/**
 * The drawn shape every shared menu takes. A panel insets its entries by 4px of padding plus the 1px border, so
 * an entry's edge sits 5px inside the sheet. Every entry starts its label at the same x, ticked or not, because the
 * tick, icon or dot sits in the margin slot at the left and takes no space in the row.
 */
export const MENU_PANEL_CLASS_NAME = 'rounded-[5px] p-1';

export const MENU_ENTRY_CLASS_NAME =
    'relative min-h-[26px] justify-start rounded-[3px] py-[5px] pl-[26px] pr-2 text-xs focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid disabled:text-label-unavailable disabled:opacity-100 forced-colors:disabled:text-[GrayText] forced-colors:disabled:[&_*]:text-[GrayText] forced-colors:data-[disabled]:text-[GrayText] forced-colors:data-[disabled]:[&_*]:text-[GrayText]';

/** An entry rests in the secondary text colour and takes the primary one only while it is acted on. */
export const MENU_ENTRY_TONE_CLASS_NAME =
    'text-text-secondary hover:text-text-primary focus-visible:text-text-primary data-[state=open]:text-text-primary';

export const MENU_MARGIN_SLOT_CLASS_NAME =
    'absolute left-[7px] top-1/2 flex size-3 -translate-y-1/2 items-center justify-center';

export const MENU_SEPARATOR_CLASS_NAME = '-mx-1 my-[5px] h-px bg-border-soft';

export const MENU_CONTROL_ROW_CLASS_NAME = 'flex h-8 items-center gap-2.5 pl-[26px] pr-2';
