import { afterEach, describe, expect, it, vi } from 'vitest';

import { openViaBrowser } from '../helpers';

function dispatchFileSelection(input: HTMLInputElement, files: File[]): void {
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change'));
}

describe('openViaBrowser', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('retains the selected File objects on a change event', async () => {
        const file = new File(['content'], 'kick.wav');
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            dispatchFileSelection(this, [file]);
        });

        const selected = await openViaBrowser({});
        expect(selected).toHaveLength(1);
        expect(selected?.[0]).toBe(file);
    });

    it('resolves null when the change event carries no files', async () => {
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            dispatchFileSelection(this, []);
        });

        await expect(openViaBrowser({})).resolves.toBeNull();
    });

    it('resolves null when a dialog that took the window focus is cancelled', async () => {
        let input: HTMLInputElement | undefined;
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('blur'));
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        input.dispatchEvent(new Event('cancel'));

        await expect(pending).resolves.toBeNull();
    });

    it('ignores a cancel that arrives before the dialog took focus, even after a user interaction', async () => {
        const file = new File(['content'], 'song.sourdaw');
        let input: HTMLInputElement | undefined;
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
            this.dispatchEvent(new Event('cancel'));
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('pointerdown'));
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        dispatchFileSelection(input, [file]);

        await expect(pending).resolves.toEqual([file]);
    });

    it('configures multiple selection and the accept filter from the requested extensions', async () => {
        const capturedInputs: HTMLInputElement[] = [];
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            capturedInputs.push(this);
        });

        const pending = openViaBrowser({ multiple: true, filters: [{ name: 'Audio', extensions: ['wav', 'mp3'] }] });
        window.dispatchEvent(new Event('blur'));
        capturedInputs[0]?.dispatchEvent(new Event('cancel'));

        await expect(pending).resolves.toBeNull();

        expect(capturedInputs[0]?.multiple).toBe(true);
        expect(capturedInputs[0]?.accept).toBe('.wav,.mp3');
    });

    it('resolves null when a dismissed dialog returns focus and the user next acts on the page', async () => {
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new Event('pointerdown'));

        await expect(pending).resolves.toBeNull();
    });

    it('takes the selected files on the next interaction when no change event arrived', async () => {
        const file = new File(['content'], 'song.sourdaw');
        let input: HTMLInputElement | undefined;
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('focus'));
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        Object.defineProperty(input, 'files', { value: [file], configurable: true });
        window.dispatchEvent(new Event('pointerdown'));

        await expect(pending).resolves.toEqual([file]);
    });

    it('keeps a selection whose change event lands after the window focus returns', async () => {
        let input: HTMLInputElement | undefined;
        const file = new File(['content'], 'song.sourdaw');
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('focus'));
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        dispatchFileSelection(input, [file]);

        await expect(pending).resolves.toEqual([file]);
    });

    it('keeps a selection whose dialog took focus before its change event lands', async () => {
        let input: HTMLInputElement | undefined;
        const file = new File(['content'], 'song.sourdaw');
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('blur'));
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        dispatchFileSelection(input, [file]);

        await expect(pending).resolves.toEqual([file]);
    });

    it('settles a dismissed pick when a child stops the pointer event from bubbling', async () => {
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('focus'));
        const child = document.createElement('div');
        child.addEventListener('pointerdown', (event) => {
            event.stopPropagation();
        });
        document.body.append(child);
        try {
            child.dispatchEvent(new Event('pointerdown', { bubbles: true }));
            await expect(pending).resolves.toBeNull();
        } finally {
            child.remove();
        }
    });

    it('settles a dismissed pick on the next key press', async () => {
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('focus'));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

        await expect(pending).resolves.toBeNull();
    });

    it('keeps waiting for a late change instead of settling on a focus timer', async () => {
        vi.useFakeTimers();
        let input: HTMLInputElement | undefined;
        const file = new File(['content'], 'song.sourdaw');
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
        });

        const pending = openViaBrowser({});
        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(1000);
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        expect(settled).toBe(false);
        dispatchFileSelection(input, [file]);

        await expect(pending).resolves.toEqual([file]);
    });
});
