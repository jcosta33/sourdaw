import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { TOASTER_PAD_COUNT } from '../models/ToasterKit';
import { toasterStore } from '../stores/toasterStore';

import { get16LevelsTarget } from './get16LevelsTarget';
import { getToasterPadDecayRange } from './getToasterPadDecayRange';
import { type NoteRepeatRate } from './noteRepeat';
import { startNoteRepeat } from './startNoteRepeat';
import { triggerToasterPad, type LivePadLock } from './triggerPad';

export function trigger16Level(
    gridIndex: number,
    deviceId: string,
    repeat?: { bpm: number; rate: NoteRepeatRate }
): void {
    const session = get16LevelsTarget(deviceId);
    if (!session) {
        return;
    }
    const normalized = (gridIndex + 1) / TOASTER_PAD_COUNT;
    let velocity = 127;
    let lock: LivePadLock | undefined;
    switch (session.target) {
        case 'velocity':
            velocity = Math.round(normalized * 127);
            break;
        case 'tune':
            lock = { name: 'tune', value: -24 + normalized * 48 };
            break;
        case 'decay': {
            lock = { name: 'decay', value: resolveDecayLevel(deviceId, session.padIndex, normalized) };
            break;
        }
        case 'filter':
            lock = {
                name: 'filterCutoff',
                value: MIN_AUDIBLE_FREQ_HZ * (MAX_AUDIBLE_FREQ_HZ / MIN_AUDIBLE_FREQ_HZ) ** normalized,
            };
            break;
    }
    if (repeat) {
        startNoteRepeat(deviceId, session.padIndex, velocity, repeat.bpm, repeat.rate, lock);
    } else if (lock) {
        triggerToasterPad(deviceId, session.padIndex, velocity, lock);
    } else {
        triggerToasterPad(deviceId, session.padIndex, velocity);
    }
}

function resolveDecayLevel(deviceId: string, padIndex: number, normalized: number): number {
    const kit = toasterStore.value?.[deviceId]?.kit;
    const pad = kit?.pads[padIndex];
    const range = kit && pad ? getToasterPadDecayRange(kit, pad) : { min: 0, max: 1 };
    return range.min + normalized * (range.max - range.min);
}
