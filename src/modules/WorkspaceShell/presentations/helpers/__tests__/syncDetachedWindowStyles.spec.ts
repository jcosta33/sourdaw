import { afterEach, describe, expect, it, vi } from 'vitest';

import { syncDetachedWindowStyles } from '../syncDetachedWindowStyles';

describe('syncDetachedWindowStyles', () => {
    const cleanups: Array<() => void> = [];

    afterEach(() => {
        while (cleanups.length > 0) {
            const fn = cleanups.pop();
            fn?.();
        }
    });

    it('copies root attributes, CSS custom properties, body classes, links, and styles to the target document', () => {
        const root = document.documentElement;
        const body = document.body;
        const previousLang = root.getAttribute('lang');
        const previousDir = root.getAttribute('dir');
        const previousClass = root.className;
        const previousTheme = root.getAttribute('data-theme');
        const previousScale = root.style.getPropertyValue('--ui-scale');
        const previousBodyClass = body.className;

        root.setAttribute('lang', 'en');
        root.setAttribute('dir', 'ltr');
        root.className = 'dark';
        root.setAttribute('data-theme', 'sourdaw-dark');
        root.style.setProperty('--ui-scale', '1.15');
        body.className = 'bg-background antialiased';

        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '/assets/theme.css';
        document.head.appendChild(link);

        const iconLink = document.createElement('link');
        iconLink.rel = 'icon';
        iconLink.href = '/favicon.ico';
        document.head.appendChild(iconLink);

        const style = document.createElement('style');
        style.textContent = '.mixer-strip { color: red; }';
        document.head.appendChild(style);

        const targetDoc = document.implementation.createHTMLDocument('Detached');
        const dispose = syncDetachedWindowStyles(document, targetDoc);

        cleanups.push(() => {
            dispose();
            link.remove();
            iconLink.remove();
            style.remove();
            if (previousLang === null) {
                root.removeAttribute('lang');
            } else {
                root.setAttribute('lang', previousLang);
            }
            if (previousDir === null) {
                root.removeAttribute('dir');
            } else {
                root.setAttribute('dir', previousDir);
            }
            root.className = previousClass;
            if (previousTheme === null) {
                root.removeAttribute('data-theme');
            } else {
                root.setAttribute('data-theme', previousTheme);
            }
            if (previousScale === '') {
                root.style.removeProperty('--ui-scale');
            } else {
                root.style.setProperty('--ui-scale', previousScale);
            }
            body.className = previousBodyClass;
        });

        expect(targetDoc.documentElement.getAttribute('lang')).toBe('en');
        expect(targetDoc.documentElement.getAttribute('dir')).toBe('ltr');
        expect(targetDoc.documentElement.className).toBe('dark');
        expect(targetDoc.documentElement.getAttribute('data-theme')).toBe('sourdaw-dark');
        expect(targetDoc.documentElement.style.getPropertyValue('--ui-scale')).toBe('1.15');

        expect(targetDoc.body.classList.contains('bg-background')).toBe(true);
        expect(targetDoc.body.classList.contains('antialiased')).toBe(true);
        expect(targetDoc.body.classList.contains('h-full')).toBe(true);
        expect(targetDoc.body.classList.contains('bg-surface-app')).toBe(true);

        const copiedLinks = [...targetDoc.head.querySelectorAll('link[rel="stylesheet"]')];
        expect(copiedLinks).toHaveLength(1);
        expect(copiedLinks[0]?.getAttribute('href')).toBe(link.href);
        expect(targetDoc.head.querySelector('link[rel="icon"]')).toBeNull();

        const copiedStyles = [...targetDoc.head.querySelectorAll('style')];
        expect(copiedStyles).toHaveLength(1);
        expect(copiedStyles[0]?.textContent).toBe('.mixer-strip { color: red; }');
    });

    it('live-syncs root attribute changes and new head style elements until disposed', async () => {
        const sourceDoc = document.implementation.createHTMLDocument('Source');
        const targetDoc = document.implementation.createHTMLDocument('Target');
        sourceDoc.documentElement.className = 'dark';

        const dispose = syncDetachedWindowStyles(sourceDoc, targetDoc);
        cleanups.push(dispose);

        sourceDoc.documentElement.className = 'light';
        sourceDoc.documentElement.setAttribute('data-theme', 'high-contrast');
        sourceDoc.documentElement.style.setProperty('--font-scale', '1.25');

        const lateStyle = sourceDoc.createElement('style');
        lateStyle.textContent = '.hmr-chunk { display: flex; }';
        sourceDoc.head.appendChild(lateStyle);

        const lateLink = sourceDoc.createElement('link');
        lateLink.rel = 'stylesheet';
        lateLink.href = 'https://localhost:5173/chunk.css';
        sourceDoc.head.appendChild(lateLink);

        await vi.waitFor(() => {
            expect(targetDoc.documentElement.className).toBe('light');
            expect(targetDoc.documentElement.getAttribute('data-theme')).toBe('high-contrast');
            expect(targetDoc.documentElement.style.getPropertyValue('--font-scale')).toBe('1.25');
            expect(targetDoc.head.querySelectorAll('style')).toHaveLength(1);
            expect(targetDoc.head.querySelector('style')?.textContent).toBe('.hmr-chunk { display: flex; }');
            expect(targetDoc.head.querySelector('link[rel="stylesheet"]')?.getAttribute('href')).toBe(
                'https://localhost:5173/chunk.css'
            );
        });

        dispose();

        sourceDoc.documentElement.className = 'after-dispose';
        const ignoredStyle = sourceDoc.createElement('style');
        ignoredStyle.textContent = '.ignored {}';
        sourceDoc.head.appendChild(ignoredStyle);

        await Promise.resolve();

        expect(targetDoc.documentElement.className).toBe('light');
        expect(targetDoc.head.querySelectorAll('style')).toHaveLength(1);
    });
});
