import { afterEach, describe, expect, it } from 'vitest';

import { isDeviceEditorControlTarget } from '../isDeviceEditorControlTarget';

function mount(markup: string, selector = 'input'): Element {
    document.body.innerHTML = markup;
    const target = document.querySelector(selector);
    if (!target) {
        throw new Error(`The markup holds no ${selector}`);
    }
    return target;
}

function inDeviceWindow(input: string): string {
    return `<div role="dialog" data-device-editor aria-modal="false">${input}</div>`;
}

function inDevicePopover(content: string, attributes = ''): string {
    const suffix = attributes ? ` ${attributes}` : '';
    return `<div role="dialog" data-device-editor-popover${suffix}>${content}</div>`;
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

describe('isDeviceEditorControlTarget with a device editor popover', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('admits a button inside a marked popover without aria-modal or with aria-modal="false"', () => {
        const unmarked = mount(inDevicePopover('<button type="button">Preset</button>'), 'button');
        expect(isDeviceEditorControlTarget(unmarked)).toBe(true);

        const nonModal = mount(
            inDevicePopover('<button type="button">Preset</button>', 'aria-modal="false"'),
            'button'
        );
        expect(isDeviceEditorControlTarget(nonModal)).toBe(true);
    });

    it('leaves an empty search input and a text input inside a marked popover returning false', () => {
        const searchInput = mount(inDevicePopover('<input type="search" value="" />'), 'input');
        expect(isDeviceEditorControlTarget(searchInput)).toBe(false);

        const textInput = mount(inDevicePopover('<input type="text" />'), 'input');
        expect(isDeviceEditorControlTarget(textInput)).toBe(false);
    });

    it('leaves a button inside a modal marked popover returning false', () => {
        const modalButton = mount(
            inDevicePopover('<button type="button">Preset</button>', 'aria-modal="true"'),
            'button'
        );

        expect(isDeviceEditorControlTarget(modalButton)).toBe(false);
    });

    it.each([
        ['alertdialog', '<div role="alertdialog"><button type="button">Delete</button></div>'],
        ['unmarked dialog', '<div role="dialog"><button type="button">Confirm</button></div>'],
        ['menu', '<div role="menu"><button type="button">Item</button></div>'],
        ['listbox', '<div role="listbox"><button type="button">Option</button></div>'],
    ])('leaves a button inside a nested %s returning false', (_label, nested) => {
        const button = mount(inDevicePopover(nested), 'button');

        expect(isDeviceEditorControlTarget(button)).toBe(false);
    });

    it('leaves a button inside an unmarked dialog returning false', () => {
        const button = mount('<div role="dialog"><button type="button">Preset</button></div>', 'button');

        expect(isDeviceEditorControlTarget(button)).toBe(false);
    });
});
