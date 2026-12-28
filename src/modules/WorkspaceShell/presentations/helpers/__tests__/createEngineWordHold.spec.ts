import { beforeEach, describe, expect, it } from 'vitest';

import { createEngineWordHold } from '../createEngineWordHold';

type Hold = ReturnType<typeof createEngineWordHold>;
type Moment = Parameters<Hold>[0];

const ready = { tone: 'muted', word: 'Audio ready', help: 'press Play' } as const;
const running = { tone: 'success', word: 'Audio running', help: null } as const;
const suspended = { tone: 'warning', word: 'Audio suspended', help: 'press Stop' } as const;
const stopped = { tone: 'danger', word: 'Audio stopped', help: 'check output' } as const;
const starting = { tone: 'muted', word: 'Audio starting', help: null } as const;

const atRest: Moment = { indicator: ready, native: null, webAudioState: 'suspended', isPlaying: false };
const waking: Moment = { indicator: suspended, native: null, webAudioState: 'suspended', isPlaying: true };
const awake: Moment = { indicator: running, native: null, webAudioState: 'running', isPlaying: true };
const nativeDown: Moment = {
    indicator: stopped,
    native: { running: false },
    webAudioState: 'running',
    isPlaying: false,
};
const nativeUp: Moment = { ...nativeDown, indicator: running, native: { running: true } };

describe('createEngineWordHold', () => {
    let hold: Hold;

    beforeEach(() => {
        hold = createEngineWordHold();
    });

    describe('after Play on a suspended context', () => {
        beforeEach(() => {
            hold(atRest, 0);
        });

        it('goes from ready to running when the context wakes quickly', () => {
            const shown = [hold(waking, 1_000), hold(waking, 1_299), hold(awake, 1_300)];

            expect(shown).toEqual([ready, ready, running]);
        });

        it('says starting while a slow context wakes', () => {
            const shown = [hold(waking, 1_000), hold(waking, 1_300), hold(waking, 3_999), hold(awake, 4_100)];

            expect(shown).toEqual([ready, starting, starting, running]);
        });

        it('says suspended once a context has not woken in three seconds', () => {
            hold(waking, 1_000);

            expect([hold(waking, 3_999), hold(waking, 4_000)]).toEqual([starting, suspended]);
        });

        it('says suspended after the quiet wait when the roll had been heard running', () => {
            hold(awake, 1_000);

            const shown = [hold(waking, 2_000), hold(waking, 2_299), hold(waking, 2_300)];

            expect(shown).toEqual([running, running, suspended]);
        });

        it('shows the stop at once, and starts the next roll from nothing', () => {
            hold(awake, 1_000);
            hold(waking, 2_000);

            expect(hold(atRest, 2_100)).toEqual(ready);
            const shown = [hold(waking, 3_000), hold(waking, 3_300)];
            expect(shown).toEqual([ready, starting]);
        });
    });

    describe('as the native engine takes over', () => {
        it('reads a stopped engine as starting for a moment, then as stopped', () => {
            hold(atRest, 4_000);

            const shown = [hold(nativeDown, 5_000), hold(nativeDown, 6_499), hold(nativeDown, 6_500)];

            expect(shown).toEqual([starting, starting, stopped]);
        });

        it('says stopped at once when the native engine is already heard on the first reading', () => {
            expect(hold(nativeDown, 5_000)).toEqual(stopped);
        });

        it('says stopped at once when the engine had been running since it took over', () => {
            hold(atRest, 4_000);
            hold(nativeUp, 5_000);

            expect(hold(nativeDown, 5_100)).toEqual(stopped);
        });

        it('gives the next takeover its own moment', () => {
            hold(atRest, 4_000);
            hold(nativeUp, 5_000);
            hold(atRest, 6_000);

            expect(hold(nativeDown, 7_000)).toEqual(starting);
            expect(hold(nativeDown, 8_500)).toEqual(stopped);
        });
    });
});
