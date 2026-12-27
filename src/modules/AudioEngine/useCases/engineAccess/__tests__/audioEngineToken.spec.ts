import { beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';

import { registerAudioEngine } from '../audioEngineToken';
import { createAudioEngine } from '../createAudioEngine';
import { readAudioEngine } from '../readAudioEngine';

describe('audioEngineToken', () => {
    beforeEach(() => {
        Container.clear();
    });

    it('refuses a read before registration and names the registrar', () => {
        expect(() => readAudioEngine()).toThrow(/registerDeviceEnginePorts in src\/app\/registerDeviceEnginePorts\.ts/);
    });

    it('returns the engine that was registered', () => {
        const engine = createAudioEngine();

        registerAudioEngine(engine);

        expect(readAudioEngine()).toBe(engine);
    });

    it('returns the second engine once a second one is registered', () => {
        const first = createAudioEngine();
        const second = createAudioEngine();
        registerAudioEngine(first);

        registerAudioEngine(second);

        expect(readAudioEngine()).toBe(second);
        expect(readAudioEngine()).not.toBe(first);
    });
});
