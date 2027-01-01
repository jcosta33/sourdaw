import { MENU_ENTRY_CLASS_NAME, MENU_ENTRY_TONE_CLASS_NAME, MENU_SEPARATOR_CLASS_NAME } from '#/utils/Styles/menuShape';

/** Shared context-menu button styles used across mixer and timeline menus. */
export const menuBtnClass = `${MENU_ENTRY_CLASS_NAME} ${MENU_ENTRY_TONE_CLASS_NAME} flex w-full items-center hover:bg-white/[0.06] text-left transition-colors`;

/** Menu separator. */
export const menuSepClass = MENU_SEPARATOR_CLASS_NAME;

/** Menu shortcut hint (right-aligned). */
export const menuShortcutClass = 'ml-auto pl-4 text-muted-foreground';
