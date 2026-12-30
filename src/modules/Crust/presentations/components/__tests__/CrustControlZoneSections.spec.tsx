import { render, screen, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CrustControlZone } from '../CrustControlZone';
import { CrustLimiterModeControls } from '../CrustLimiterModeControls';

function selectSection(name: string): void {
    fireEvent.change(screen.getByRole('combobox', { name: 'Crust section' }), { target: { value: name } });
}

function renderZone(
    section: string,
    patch: Partial<CrustPatch> = {},
    setParam = vi.fn<(key: keyof CrustPatch, value: unknown) => void>()
): { setParam: typeof setParam } & ReturnType<typeof render> {
    const rendered = render(
        <CrustControlZone
            patch={{ ...DEFAULT_CRUST_PATCH, ...patch }}
            setParam={setParam}
            lufsIntegrated={-14.2}
            lufsShortTerm={-13.6}
            lufsMomentary={-12.1}
            lra={4.5}
            truepeakMax={-0.8}
            grDb={-2.3}
        />
    );
    selectSection(section);
    return { ...rendered, setParam };
}

describe('Crust style', () => {
    it('marks the tile matching the current style as pressed and forwards clicks to setParam', () => {
        const setParam = vi.fn();
        render(<CrustLimiterModeControls patch={{ ...DEFAULT_CRUST_PATCH, style: 'punchy' }} setParam={setParam} />);

        expect(screen.getByRole('button', { name: 'Style PUNCHY' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Style TRANSPARENT' })).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(screen.getByRole('button', { name: 'Style LOUD' }));

        // Style→algorithm sync lives on setCrustParamWithAudio so a Style click does not
        // schedule a second engine algorithm write.
        expect(setParam).toHaveBeenCalledTimes(1);
        expect(setParam).toHaveBeenCalledWith('style', 'loud');
        expect(setParam).not.toHaveBeenCalledWith('algorithm', expect.anything());
    });
});

describe('CrustControlZone Limiter', () => {
    it('marks Wall pressed when the patch style is loud and algorithm is wall', () => {
        render(
            <CrustLimiterModeControls
                patch={{ ...DEFAULT_CRUST_PATCH, style: 'loud', algorithm: 'wall' }}
                setParam={vi.fn()}
            />
        );

        expect(screen.getByRole('group', { name: 'Limiter style' })).toBeInTheDocument();
        expect(screen.getByRole('group', { name: 'Limiter algorithm' })).toBeInTheDocument();
        const algorithm = within(screen.getByRole('group', { name: 'Limiter algorithm' }));
        expect(algorithm.getByRole('button', { name: 'Wall' })).toHaveAttribute('aria-pressed', 'true');
        expect(algorithm.getByRole('button', { name: 'Transparent' })).toHaveAttribute('aria-pressed', 'false');
    });
});

describe('CrustControlZone Saturation', () => {
    it('disables saturation algorithms and knobs when saturation is off', () => {
        const { setParam } = renderZone('Saturation', { satEnabled: false });

        for (const name of ['Soft', 'Hard', 'Tape', 'Tube', 'Fold']) {
            expect(screen.getByRole('button', { name })).toBeDisabled();
        }
        for (const name of ['Drive', 'Mix']) {
            const knob = screen.getByRole('slider', { name });
            expect(knob).toHaveAttribute('aria-disabled', 'true');
            fireEvent.keyDown(knob, { key: 'ArrowUp' });
        }
        expect(setParam).not.toHaveBeenCalled();
    });

    it('shows the HOT badge only once satEnabled and drive both cross their thresholds', () => {
        const cold = renderZone('Saturation', { satEnabled: true, satDrive: 6 });
        expect(cold.queryByText('HOT')).not.toBeInTheDocument();
        cold.unmount();

        const enabledHot = renderZone('Saturation', { satEnabled: true, satDrive: 6.1 });
        expect(enabledHot.getByText('HOT')).toBeInTheDocument();
        enabledHot.unmount();

        const disabledHot = renderZone('Saturation', { satEnabled: false, satDrive: 12 });
        expect(disabledHot.queryByText('HOT')).not.toBeInTheDocument();
    });
});

describe('CrustControlZone Routing', () => {
    it('forwards the multi-band selection to setParam', () => {
        const { setParam } = renderZone('Routing', { multiBand: 'wideband' });

        fireEvent.click(screen.getByRole('button', { name: '3-band' }));

        expect(setParam).toHaveBeenCalledWith('multiBand', '3band');
    });

    it('only renders the sidechain HPF knob once scHpfEnabled is on', () => {
        const off = renderZone('Routing', { scHpfEnabled: false });
        expect(off.queryByText('HPF')).not.toBeInTheDocument();
        off.unmount();

        renderZone('Routing', { scHpfEnabled: true });
        expect(screen.getByText('HPF')).toBeInTheDocument();
    });
});

describe('CrustControlZone Dither', () => {
    it('hides the output-bit-depth chips while dither is off', () => {
        renderZone('Dither', { dither: 'off' });

        expect(screen.queryByRole('button', { name: '24-bit' })).not.toBeInTheDocument();
    });

    it('shows the output-bit-depth chips once dither is enabled and forwards clicks to setParam', () => {
        const { setParam } = renderZone('Dither', { dither: 'powr2', outputBitDepth: 16 });

        fireEvent.click(screen.getByRole('button', { name: '24-bit' }));

        expect(setParam).toHaveBeenCalledWith('outputBitDepth', 24);
    });

    it('forwards the dither selection to setParam', () => {
        const { setParam } = renderZone('Dither', { dither: 'off' });

        fireEvent.change(screen.getByRole('combobox', { name: /dither mode/i }), { target: { value: 'powr2' } });

        expect(setParam).toHaveBeenCalledWith('dither', 'powr2');
    });
});

describe('CrustControlZone Loudness', () => {
    it('renders each stat row formatted to one decimal with its unit suffix', () => {
        renderZone('Loudness');

        const stats = screen.getByRole('group', { name: /loudness statistics/i });
        expect(stats).toHaveTextContent('-14.2 LUFS');
        expect(stats).toHaveTextContent('-13.6 LUFS');
        expect(stats).toHaveTextContent('-12.1 LUFS');
        expect(stats).toHaveTextContent('4.5 LU');
        expect(stats).toHaveTextContent('-0.8 dBTP');
        expect(stats).toHaveTextContent('-2.3 dB');
    });

    it('uses an opaque semantic role for every loudness label', () => {
        renderZone('Loudness');

        for (const label of ['Integrated', 'ST Live', 'MOM Live', 'LRA', 'TP Max', 'GR Live']) {
            expect(screen.getByText(label)).toHaveClass('text-muted-foreground');
            expect(screen.getByText(label)).not.toHaveClass('text-muted-foreground/40');
        }
    });

    it('labels live readings separately from the held true peak', () => {
        renderZone('Loudness');

        for (const [label, value] of [
            ['ST Live', '-13.6 LUFS'],
            ['MOM Live', '-12.1 LUFS'],
            ['GR Live', '-2.3 dB'],
            ['TP Max', '-0.8 dBTP'],
        ] as const) {
            expect(screen.getByText(label).parentElement).toHaveTextContent(value);
        }

        for (const label of ['ST Max', 'MOM Max', 'GR Max']) {
            expect(screen.queryByText(label)).not.toBeInTheDocument();
        }
    });

    it('uses opaque semantic foregrounds for every loudness value', () => {
        renderZone('Loudness');

        for (const value of ['-14.2 LUFS', '-13.6 LUFS', '-12.1 LUFS', '4.5 LU', '-0.8 dBTP', '-2.3 dB']) {
            const element = screen.getByText(value);
            expect(element, value).toHaveClass('text-foreground');
            expect(element.className, value).not.toMatch(/text-foreground\//u);
        }
    });
});

it.each([
    ['Limiter', ['Lookahead', 'Attack', 'Release', 'Link Trans', 'Link Rel']],
    ['Saturation', ['Drive', 'Mix']],
    ['Routing', ['Multi-band', 'Stereo', 'SC HPF', 'HPF']],
    ['Dither', ['Dithering']],
])('uses opaque semantic foregrounds for %s control labels', (section, labels) => {
    renderZone(section, { scHpfEnabled: true });

    for (const label of labels) {
        const element = screen.getByText(label);
        expect(element, label).toHaveClass('text-muted-foreground');
        expect(element.className, label).not.toMatch(/text-muted-foreground\//u);
    }
});
