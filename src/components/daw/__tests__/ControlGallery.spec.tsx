import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { fireEvent, render, screen, within } from '@testing-library/react';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { readStylesheet } from '#/styles/testing/readStylesheet';

import { ControlGallery } from '../ControlGallery';

import { EXPECTED_GALLERY_TOKENS } from './controlGalleryExpectedTokens';

const tokenSource = readStylesheet('src/styles/tokens.css');

/** The keys of the object a component names `name`, read from its source: the sizes it can be asked for. */
function objectKeys(path: string, name: string): string[] {
    const source = readFileSync(resolve(process.cwd(), path), 'utf8');
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const keys: string[] = [];
    const visit = (node: ts.Node): void => {
        ts.forEachChild(node, visit);
        if (!ts.isPropertyAssignment(node) && !ts.isVariableDeclaration(node)) {
            return;
        }
        if (node.name.getText() !== name || !node.initializer || !ts.isObjectLiteralExpression(node.initializer)) {
            return;
        }
        for (const property of node.initializer.properties) {
            keys.push(property.name?.getText().replaceAll("'", '') ?? '');
        }
    };
    visit(file);
    return keys;
}

describe('ControlGallery', () => {
    it('renders every unique CSS token declaration from the source', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const tokenList = screen.getByRole('list', { name: 'Design tokens' });
        const rows = within(tokenList).getAllByRole('listitem');
        const names = rows.map((row) => row.getAttribute('data-token-name'));
        expect(names).toEqual(EXPECTED_GALLERY_TOKENS.map(({ name }) => name));
        expect(names).toEqual(
            expect.arrayContaining(['--text-metadata', '--text-label', '--text-value', '--text-body'])
        );
    });

    it('shows every state of the checkbox and the radio', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const row = within(screen.getByRole('region', { name: 'Checkbox and radio' }));

        for (const role of ['checkbox', 'radio']) {
            expect(row.getByRole(role, { name: `Unchecked ${role}` })).not.toBeChecked();
            expect(row.getByRole(role, { name: `Checked ${role}` })).toBeChecked();
            expect(row.getByRole(role, { name: `Disabled ${role}` })).toBeDisabled();
            expect(row.getByRole(role, { name: `Disabled checked ${role}` })).toBeChecked();
            expect(row.getByRole(role, { name: `Disabled checked ${role}` })).toBeDisabled();
        }
        expect(row.getByRole('checkbox', { name: 'Mixed checkbox' })).toBePartiallyChecked();

        const unchecked = row.getByRole('checkbox', { name: 'Unchecked checkbox' });
        fireEvent.click(unchecked);
        expect(unchecked).toBeChecked();
    });

    it('renders every exact Dark value and only source-declared Light overrides', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const tokenList = screen.getByRole('list', { name: 'Design tokens' });
        const rows = within(tokenList).getAllByRole('listitem');
        const rowFor = (name: string) => {
            const row = rows.find((candidate) => candidate.getAttribute('data-token-name') === name);
            if (row === undefined) {
                throw new Error(`Missing gallery row for ${name}`);
            }
            return row;
        };

        for (const token of EXPECTED_GALLERY_TOKENS) {
            const row = rowFor(token.name);
            expect(row.querySelector('[data-theme-value="dark"]')?.textContent, `${token.name} Dark`).toBe(
                token.darkValue ?? '—'
            );
            const light = row.querySelector('[data-theme-value="light"]');
            // A missing Light cell reads as null, so it matches only a token with no Light override.
            expect(light?.textContent ?? null, `${token.name} Light`).toBe(token.lightValue);
        }
        // Keep one fixed expectation outside the source-derived oracle so a
        // shared source/parser regression cannot move both sides together.
        expect(rowFor('--color-accent-pink').querySelector('[data-theme-value="light"]')?.textContent).toBe('#743c54');
    });

    it('renders the six real shared control categories in supported states', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        for (const title of ['Knob', 'Fader', 'Toggle', 'LED', 'Meter', 'Display']) {
            expect(screen.getByRole('region', { name: title })).toBeInTheDocument();
        }
        expect(screen.getByText('Learning')).toBeInTheDocument();
        expect(screen.getByText('Mapped')).toBeInTheDocument();
        expect(screen.getByText('Silence:')).toBeInTheDocument();
        expect(screen.getByText('Unity:', { exact: false })).toBeInTheDocument();
        expect(screen.getByText('Headroom:', { exact: false })).toBeInTheDocument();
        expect(screen.getByText('Idle')).toBeInTheDocument();
        expect(screen.getByText('Signal')).toBeInTheDocument();
        expect(screen.getByText('Clipping')).toBeInTheDocument();
        expect(screen.getByText('−12.4 dBFS')).toBeInTheDocument();
        expect(screen.getByText(/RECORDING/)).toBeInTheDocument();
    });

    it('shows solo, mute, record and monitor latches lit side by side', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const latches = within(screen.getByRole('group', { name: 'Lit latches' })).getAllByRole('button');

        expect(latches.map((latch) => latch.textContent)).toEqual(['S', 'M', 'R', 'O']);
        for (const latch of latches) {
            expect(latch).toHaveAttribute('data-active', 'true');
            expect(latch).toHaveClass('daw-key-on');
        }
    });

    it('draws the inline size only as a link inside a sentence', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const inline = within(screen.getByRole('region', { name: 'Button' }))
            .getAllByRole('button')
            .filter((button) => button.getAttribute('data-size') === 'inline');

        expect(inline.map((button) => button.getAttribute('data-variant'))).toEqual(['link']);
        expect(inline[0]?.parentElement?.textContent).not.toBe(inline[0]?.textContent);
    });

    it('shows each icon key and transport key size under its name', () => {
        render(<ControlGallery tokenCss={tokenSource} />);

        for (const size of ['icon-xs', 'icon-sm', 'icon-wide', 'icon', 'icon-panel']) {
            expect(screen.getByRole('button', { name: `size ${size}` })).toBeInTheDocument();
        }
        const transport = within(screen.getByRole('group', { name: 'Transport latches' })).getAllByRole('button');
        expect(transport.map((latch) => latch.title)).toEqual([
            'size transport',
            'size transport-play',
            'size transport-toggle',
        ]);
    });

    it('shows each icon key size on beside the ones at rest', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const keys = within(screen.getByRole('group', { name: 'Icon keys on' })).getAllByRole('button');
        const sizes = ['icon-xs', 'icon-sm', 'icon-transport', 'icon-wide', 'icon', 'icon-panel-sm', 'icon-panel'];

        expect(keys.map((key) => key.getAttribute('data-size'))).toEqual(sizes);
        expect(keys.filter((key) => key.getAttribute('aria-pressed') !== 'true')).toEqual([]);
    });

    it('shows the bar key off and on', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const keys = within(screen.getByRole('group', { name: 'Bar keys' })).getAllByRole('button');

        expect(keys.map((key) => [key.getAttribute('data-size'), key.getAttribute('aria-pressed')])).toEqual([
            ['bar', 'false'],
            ['bar', 'true'],
        ]);
    });

    it('shows the groove lying and standing', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const groove = screen.getByRole('region', { name: 'Groove' });

        for (const direction of ['daw-groove-x', 'daw-groove-y']) {
            expect(groove.querySelector(`.${direction}`), direction).toHaveAttribute('aria-hidden', 'true');
        }
    });

    it('shows each device panel size', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const region = (name: string) => within(screen.getByRole('region', { name }));

        expect(screen.getByRole('button', { name: 'size panel' })).toHaveAttribute('data-size', 'panel');
        for (const name of ['Grown panel keys', 'Equal panel keys']) {
            const keys = within(region('Panel key slot').getByRole('group', { name })).getAllByRole('button');
            expect(keys.map((key) => key.getAttribute('data-size'))).toEqual(Array(3).fill('panel-segment'));
        }
        for (const name of ['Pattern A1', 'Breakbeat with ghost notes']) {
            expect(region('Preset slot').getByText(name).parentElement).toHaveClass('w-[128px]');
        }
        const packed = region('Panel key slot').getByRole('group', { name: 'Packed panel keys' });
        expect(within(packed).getAllByRole('button')).toHaveLength(8);
        expect(packed).toHaveClass('flex-wrap', '*:px-2');
        const columns = region('Panel key slot').getByRole('group', { name: 'Column panel keys' });
        expect(within(columns).getAllByRole('button')).toHaveLength(8);
        expect(columns.style.gridTemplateColumns).toBe(
            'repeat(auto-fill, minmax(max(min(48px, 100%), 25% - 1.52px), 1fr))'
        );
        for (const size of ['regular', 'browser', 'panel', 'title']) {
            expect(region('Tab strip').getByRole('tablist', { name: `${size} tabs` })).toBeInTheDocument();
        }
        expect(region('Select').getByRole('button', { name: /^Gallery patch: /u })).toBeEnabled();
        const select = (name: string) => region('Select').getByRole('combobox', { name });
        expect(select('size panel select')).toBeEnabled();
        expect(select('Disabled panel select')).toBeDisabled();
        expect(select('size micro select')).toHaveClass('h-5');
        expect(select('size sm select')).toHaveClass('h-6');
        for (const name of ['size panel select', 'Disabled panel select']) {
            expect(select(name)).toHaveClass('h-7', 'daw-select-chevron');
        }
        // Each knob's ring is as wide as its size draws it: panel-xs, panel-sm, panel, panel-lg and panel again.
        const ringWidth = (slider: HTMLElement): string | undefined =>
            slider.querySelector<HTMLElement>('[style*="conic-gradient"]')?.style.width;
        expect(
            region('Device knob')
                .getAllByRole('slider')
                .map((slider) => [slider.getAttribute('aria-label'), ringWidth(slider)])
        ).toEqual([
            ['Attack', '36px'],
            ['Release', '38px'],
            ['Ratio', '56px'],
            ['Threshold', '78px'],
            ['Makeup', '56px'],
        ]);
        for (const size of ['panel-xs', 'panel-sm', 'panel-lg']) {
            expect(region('Knob').getByRole('slider', { name: size })).toBeInTheDocument();
        }
    });

    it('shows every Button size that exists', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const buttons = within(screen.getByRole('region', { name: 'Button' })).getAllByRole('button');
        // A panel's segment is one choice in a slot, so the gallery shows that size in the panel key slot.
        const segments = within(screen.getByRole('region', { name: 'Panel key slot' }))
            .getAllByRole('button')
            .filter((button) => button.getAttribute('data-size') === 'panel-segment');
        const shown = new Set([...buttons, ...segments].map((button) => button.getAttribute('data-size')));
        // `bare` leaves the size to the caller, so there is nothing to show.
        const existing = objectKeys('src/components/ui/button.tsx', 'size').filter((size) => size !== 'bare');

        expect(Array.from(shown).toSorted()).toEqual(existing.toSorted());
    });

    it('shows every LatchButton size that exists', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const latches = ['Latch sizes', 'Transport latches'].flatMap((name) =>
            within(screen.getByRole('group', { name })).getAllByRole('button')
        );
        const existing = objectKeys('src/components/daw/LatchButton.tsx', 'sizeStyles');

        const titles = latches.map((latch) => latch.title);
        const expected = existing.map((size) => `size ${size}`);

        expect(titles.toSorted()).toEqual(expected.toSorted());
    });

    it('shows a value readout that can be set and one that is locked', () => {
        render(<ControlGallery tokenCss={tokenSource} />);

        expect(screen.getByRole('spinbutton', { name: 'Level' })).toHaveAttribute('aria-readonly', 'false');
        expect(screen.getByRole('spinbutton', { name: 'Locked level' })).toHaveAttribute('aria-readonly', 'true');
    });

    it('keeps interactions local and exposes visible state changes', () => {
        render(<ControlGallery tokenCss={tokenSource} />);
        const toggle = screen.getByRole('button', { name: 'Gallery bypass' });
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByText('Bypassed')).toBeInTheDocument();

        const knob = screen.getByRole('slider', { name: 'Width' });
        const knobReadout = screen.getByLabelText('Knob value');
        const initialKnobValue = knobReadout.textContent;
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        expect(knobReadout.textContent).not.toBe(initialKnobValue);

        const fader = screen.getByRole('slider', { name: 'Gallery gain fader' });
        const faderReadout = screen.getByLabelText('Fader value');
        const initialFaderValue = faderReadout.textContent;
        fireEvent.keyDown(fader, { key: 'ArrowUp' });
        fireEvent.keyUp(fader, { key: 'ArrowUp' });
        expect(faderReadout.textContent).not.toBe(initialFaderValue);

        const meter = screen.getByRole('meter', { name: 'Gallery level meter' });
        expect(meter).toHaveAttribute('aria-valuenow', '68');
        const meterButton = screen.getByRole('button', { name: 'Peak' });
        fireEvent.click(meterButton);
        expect(meterButton).toHaveAttribute('aria-pressed', 'true');
        expect(meter).toHaveAttribute('aria-valuenow', '100');
    });
});
