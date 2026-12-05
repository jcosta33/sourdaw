import { beforeEach, describe, expect, it, vi } from 'vitest';

type PortModule = typeof import('../commandTrackDefaultsPort');

describe('commandTrackDefaultsPort', () => {
    let port: PortModule['commandTrackDefaultsPort'];

    beforeEach(async () => {
        // A fresh module graph holds an unfilled port; the shared spec fixture fills only the first one.
        vi.resetModules();
        port = (await import('../commandTrackDefaultsPort')).commandTrackDefaultsPort;
    });

    it('throws naming the port, the fill and its registrar while no provider is registered', () => {
        expect(() => port.reserveTrackColor()).toThrow('commandTrackDefaultsPort.reserveTrackColor');
        expect(() => port.reserveTrackColor()).toThrow(
            'commandTrackDefaultsPort.setTrackColorProvider() from registerCorePorts() in src/app/bootstrap.ts'
        );
    });

    it('serves each color the provider reserves', () => {
        const colors = ['#111111', '#222222'];
        port.setTrackColorProvider(() => colors.shift()!);

        expect(port.reserveTrackColor()).toBe('#111111');
        expect(port.reserveTrackColor()).toBe('#222222');
    });

    it('a second fill replaces the first', () => {
        port.setTrackColorProvider(() => '#111111');
        port.setTrackColorProvider(() => '#222222');

        expect(port.reserveTrackColor()).toBe('#222222');
    });
});
