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

    it('resolves null after a cancelled dialog when the user next acts on the page', async () => {
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            this.dispatchEvent(new Event('cancel'));
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('pointerdown'));

        await expect(pending).resolves.toBeNull();
    });

    it('keeps the selection when a cancel event precedes its change event', async () => {
        const file = new File(['content'], 'song.sourdaw');
        let input: HTMLInputElement | undefined;
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
            this.dispatchEvent(new Event('cancel'));
        });

        const pending = openViaBrowser({});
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
            this.dispatchEvent(new Event('cancel'));
        });

        const pending = openViaBrowser({ multiple: true, filters: [{ name: 'Audio', extensions: ['wav', 'mp3'] }] });
        window.dispatchEvent(new Event('pointerdown'));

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
        vi.useFakeTimers();
        let input: HTMLInputElement | undefined;
        const file = new File(['content'], 'song.sourdaw');
        vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            input = this;
        });

        const pending = openViaBrowser({});
        window.dispatchEvent(new Event('focus'));
        await vi.advanceTimersByTimeAsync(300);
        if (input === undefined) {
            throw new Error('openViaBrowser did not create its file input');
        }
        dispatchFileSelection(input, [file]);

        await expect(pending).resolves.toEqual([file]);
    });
});
