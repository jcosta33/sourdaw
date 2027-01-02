import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import {
    CARD_FOCUS_BAND_CLASS_NAME,
    CARD_GRADIENT_CLASS_NAME,
    DEVICE_COLOUR_CLASS_NAME,
    InstrumentCard,
    KIND_COLOUR_CLASS_NAME,
} from '../InstrumentCard';

import type { DeviceArtId } from '../deviceArt';

const DEVICE_IDS = Object.keys(DEVICE_COLOUR_CLASS_NAME) as DeviceArtId[];

describe('InstrumentCard', () => {
    it('paints the device-tinted gradient and the focus band on its button', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        const classNames = screen.getByRole('button').className.split(' ');
        for (const className of [...CARD_GRADIENT_CLASS_NAME.split(' '), ...CARD_FOCUS_BAND_CLASS_NAME.split(' ')]) {
            expect(classNames).toContain(className);
        }
    });

    it('paints the literal hover radial gradient on its button', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        expect(screen.getByRole('button')).toHaveClass(
            'hover:bg-[radial-gradient(ellipse_75%_150%_at_80%_50%,color-mix(in_oklab,var(--d)_var(--card-tint-hover),var(--color-card-floor-hover)),var(--color-card-floor-hover))]'
        );
    });

    it('strokes and tints its rendered art from the device colour', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        const art = screen.getByRole('button').querySelector('svg');
        expect(art).toHaveClass('stroke-(--d)', 'text-(--d)', 'forced-colors:hidden');
        expect(art).toHaveAttribute('aria-hidden', 'true');
    });

    it('colours the kind word by the device colour and sets the name in the primary text colour', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        expect(screen.getByText('Orchestra').className.split(' ')).toContain(KIND_COLOUR_CLASS_NAME);
        expect(screen.getByText('Levain')).toHaveClass('text-text-primary');
    });

    it('sets the name in the 14px size token that carries medium weight', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        expect(screen.getByText('Levain')).toHaveClass('text-sm');
    });

    it('hides its art under forced colours', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        const art = screen.getByRole('button').querySelector('svg');
        expect(art).toHaveClass('forced-colors:hidden');
    });

    it('keeps the shared forced-colours outline on its button', () => {
        render(<InstrumentCard deviceId="levain" label="Levain" kind="Orchestra" description="d" onClick={vi.fn()} />);
        expect(screen.getByRole('button')).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
    });

    it.each(DEVICE_IDS)('reads the %s device colour from its own literal device class', (deviceId) => {
        render(<InstrumentCard deviceId={deviceId} label="Card" kind="Kind" description="d" onClick={vi.fn()} />);
        expect(screen.getByRole('button').className.split(' ')).toContain(DEVICE_COLOUR_CLASS_NAME[deviceId]);
    });

    it('should render label and invoke onClick', () => {
        const onClick = vi.fn();
        render(
            <InstrumentCard
                deviceId="levain"
                label="Levain"
                kind="Orchestra"
                description="Test description"
                onClick={onClick}
            />
        );
        expect(screen.getByText('Levain')).toBeTruthy();
        expect(screen.getByText('Orchestra')).toBeTruthy();
        fireEvent.click(screen.getByRole('button', { name: /Levain/ }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });

    it('names the card by its label and kind', () => {
        render(
            <InstrumentCard deviceId="toaster" label="Toaster" kind="Drum machine" description="d" onClick={vi.fn()} />
        );
        expect(screen.getByRole('button', { name: 'Toaster Drum machine' })).toBeInTheDocument();
    });

    it('keeps the description as the accessible description and the tooltip', () => {
        render(
            <InstrumentCard
                deviceId="grand-boule"
                label="Grand Boule"
                kind="Piano"
                description="Physical modeling · 88 keys · Modal synthesis · Pedals"
                onClick={vi.fn()}
            />
        );
        const card = screen.getByRole('button');
        expect(card).toHaveAccessibleDescription('Physical modeling · 88 keys · Modal synthesis · Pedals');
        expect(card).toHaveAttribute('title', 'Physical modeling · 88 keys · Modal synthesis · Pedals');
    });

    it('draws its art out of the accessible tree', () => {
        render(<InstrumentCard deviceId="crust" label="Crust" kind="Limiter" description="d" onClick={vi.fn()} />);
        const art = screen.getByRole('button').querySelector('svg');
        expect(art).toHaveAttribute('aria-hidden', 'true');
    });

    it('keeps the shared keyboard focus style', () => {
        render(<InstrumentCard deviceId="proof" label="Proof" kind="Mastering" description="d" onClick={vi.fn()} />);
        const classNames = screen.getByRole('button').className.split(' ');
        for (const className of FOCUS_ROW_CLASS_NAME.split(' ')) {
            expect(classNames).toContain(className);
        }
    });

    it('fires onClick when clicked regardless of device', () => {
        const onClick = vi.fn();
        render(<InstrumentCard deviceId="yeast" label="Yeast" kind="MIDI FX" description="d" onClick={onClick} />);
        fireEvent.click(screen.getByRole('button', { name: /Yeast/ }));
        expect(onClick).toHaveBeenCalledTimes(1);
    });
});
