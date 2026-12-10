import { beforeEach, describe, expect, it } from 'vitest';

import { Container } from '#/infra/di/Container';

import { audioEngine } from '../../../repositories/createWebAudioEngine';
import { registerAudioEngine } from '../audioEngineToken';
import { readAudioEngine } from '../readAudioEngine';

describe('audioEngineToken', () => {
    beforeEach(() => {
        Container.clear();
    });

    it('refuses a read before registration and names the registrar', () => {
        expect(() => readAudioEngine()).toThrow(/registerDeviceEnginePorts in src\/app\/registerDeviceEnginePorts\.ts/);
    });

    it('returns the module engine after registration, and a second fill keeps it', () => {
        registerAudioEngine();
        registerAudioEngine();

        expect(readAudioEngine()).toBe(audioEngine);
    });
});
