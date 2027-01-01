import { describe, it, expect } from 'vitest';

import { menuBtnClass, menuSepClass, menuShortcutClass } from '../contextMenuStyles';

describe('contextMenuStyles', () => {
    it('should expose menu button classes with hover and layout tokens', () => {
        expect(menuBtnClass).toContain('flex');
        expect(menuBtnClass).toContain('hover:bg-white');
    });

    it('rests a menu button in the secondary colour and raises it on hover and keyboard focus', () => {
        expect(menuBtnClass.split(' ')).toEqual(
            expect.arrayContaining([
                'text-text-secondary',
                'hover:text-text-primary',
                'focus-visible:text-text-primary',
            ])
        );
    });

    it('should expose separator and shortcut classes', () => {
        expect(menuSepClass).toContain('h-px');
        expect(menuSepClass).toContain('bg-border-soft');
        expect(menuShortcutClass).toContain('text-muted-foreground');
    });
});
