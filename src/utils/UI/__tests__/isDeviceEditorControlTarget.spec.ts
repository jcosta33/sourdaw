import { afterEach, describe, expect, it } from 'vitest';

import { isDeviceEditorControlTarget } from '../isDeviceEditorControlTarget';

function mount(markup: string): Element {
    document.body.innerHTML = markup;
    const target = document.querySelector('input');
    if (!target) {
        throw new Error('The markup holds an input');
    }
    return target;
}

function inDeviceWindow(input: string): string {
    return `<div role="dialog" data-device-editor aria-modal="false">${input}</div>`;
}

describe('isDeviceEditorControlTarget with a text input', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('admits a value field in a device window', () => {
        const input = mount(inDeviceWindow('<input type="text" data-value-field />'));

        expect(isDeviceEditorControlTarget(input)).toBe(true);
    });

    it('leaves a field that has dropped the mark, as one being typed in does', () => {
        const input = mount(inDeviceWindow('<input type="text" data-value-field />'));
        input.removeAttribute('data-value-field');

        expect(isDeviceEditorControlTarget(input)).toBe(false);
    });

    it('leaves an ordinary text input', () => {
        const input = mount(inDeviceWindow('<input type="text" />'));

        expect(isDeviceEditorControlTarget(input)).toBe(false);
    });

    it('leaves a value field outside a device window', () => {
        const input = mount('<input type="text" data-value-field />');

        expect(isDeviceEditorControlTarget(input)).toBe(false);
    });
});
