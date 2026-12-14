import { beforeEach, describe, expect, expectTypeOf, it } from 'vitest';

import { Container } from '../Container';
import { createDependencyToken } from '../DependencyToken';
import { inject } from '../inject';
import { injectDependencies } from '../testing/injectDependencies';

type Meter = { level: () => number };

const REGISTRAR = 'fillMeter in src/app/fillMeter.ts';
const MeterToken = createDependencyToken<Meter>('Meter', REGISTRAR);

describe('DependencyToken', () => {
    beforeEach(() => {
        Container.clear();
    });

    it('resolves a registered token to its value typed as the token value', () => {
        const meter: Meter = { level: () => 0.5 };
        Container.set(MeterToken, meter);

        const read = inject({ meter: MeterToken })((deps) => {
            expectTypeOf(deps.meter).toEqualTypeOf<Meter>();
            return () => deps.meter.level();
        });

        expect(read()).toBe(0.5);
    });

    it('throws on first call naming the token and its registrar when nothing filled it', () => {
        const read = inject({ meter: MeterToken })((deps) => () => deps.meter.level());

        expect(() => read()).toThrow(/Token not registered: Meter; fillMeter in src\/app\/fillMeter\.ts fills it/);
    });

    it('replaces an earlier value when set is called again', () => {
        Container.set(MeterToken, { level: () => 1 });
        Container.set(MeterToken, { level: () => 2 });

        expect(Container.get(MeterToken).level()).toBe(2);
    });

    it('lets a test override win over a registered token', () => {
        Container.set(MeterToken, { level: () => 1 });
        const read = inject({ meter: MeterToken })((deps) => () => deps.meter.level());

        injectDependencies(read, { meter: { level: () => 9 } });

        expect(read()).toBe(9);
    });
});
