import { describe, it, expect, vi } from 'vitest';

import { setGrandBouleEventBus, initGrandBouleSubscribers } from '#/modules/GrandBoule/useCases';

import { composeGrandBoule } from '../composeGrandBoule';

// Mock only the two dependencies, not `composeGrandBoule` itself, so its own
// wiring runs here.
vi.mock('#/modules/GrandBoule/useCases', () => ({
    setGrandBouleEventBus: vi.fn(),
    initGrandBouleSubscribers: vi.fn(),
}));

const eventBusMock = { emit: vi.fn(), on: vi.fn() };
const loggerMock = { info: vi.fn() };

describe('composeGrandBoule', () => {
    it('binds the shared event bus and starts the audioDevice.loaded subscriber', () => {
        composeGrandBoule({ eventBus: eventBusMock, logger: loggerMock });

        expect(setGrandBouleEventBus).toHaveBeenCalledExactlyOnceWith(eventBusMock);
        expect(initGrandBouleSubscribers).toHaveBeenCalledExactlyOnceWith({
            eventBus: eventBusMock,
            logger: loggerMock,
        });
    });
});
