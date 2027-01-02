import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

import { handleArmTrack } from '../armTrack';
import { handleSetTrackGain } from '../handleSetTrackGain';
import { handleSetTrackPan } from '../handleSetTrackPan';
import { handleSoloTrack } from '../soloTrack';

type ArmAction = Extract<AppAction, { type: 'armTrack' }>;
type SoloAction = Extract<AppAction, { type: 'soloTrack' }>;
type GainAction = Extract<AppAction, { type: 'setTrackGain' }>;
type PanAction = Extract<AppAction, { type: 'setTrackPan' }>;

const mocks = vi.hoisted(() => ({
    armTrack: vi.fn(),
    captureAutomationRecordingRollback: vi.fn<() => () => void>(() => vi.fn()),
    getMidiInputTrack: vi.fn<() => string | null>(),
    getMidiInputTrackOwnerId: vi.fn<() => string | null>(),
    getTrackStoreState: vi.fn(),
    setTrackGain: vi.fn(),
    setTrackPan: vi.fn(),
    soloTrack: vi.fn(),
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    captureAutomationRecordingRollback: mocks.captureAutomationRecordingRollback,
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    getMidiInputTrack: mocks.getMidiInputTrack,
    getMidiInputTrackOwnerId: mocks.getMidiInputTrackOwnerId,
    getNotesForClip: vi.fn(() => []),
}));
vi.mock('#/modules/Arrangement/useCases/setTrackGainPan/setTrackGain', () => ({ setTrackGain: mocks.setTrackGain }));
vi.mock('#/modules/Arrangement/useCases/setTrackGainPan/setTrackPan', () => ({ setTrackPan: mocks.setTrackPan }));
vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/recording/armTrack', () => ({ armTrack: mocks.armTrack }));
vi.mock('../../../useCases/toggleTrackState/soloTrack', () => ({ soloTrack: mocks.soloTrack }));

function armDescribedEntry(action: ArmAction): HandlerSessionActionEntry {
    const described = handleArmTrack.describe(action);
    return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
}

function soloDescribedEntry(action: SoloAction): HandlerSessionActionEntry {
    const described = handleSoloTrack.describe(action);
    return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
}

function gainDescribedEntry(action: GainAction): HandlerSessionActionEntry {
    const described = handleSetTrackGain.describe(action);
    return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
}

function panDescribedEntry(action: PanAction): HandlerSessionActionEntry {
    const described = handleSetTrackPan.describe(action);
    return { action, inverseAction: described.inverseAction ?? null, redoAction: described.redoAction };
}

const armForward: ArmAction = {
    type: 'armTrack',
    payload: { trackId: 't1', armed: true, midiInputOwnerId: 'owner-fwd' },
};
const armInverse: ArmAction = {
    type: 'armTrack',
    payload: {
        trackId: 't1',
        armed: false,
        expectedArmed: true,
        midiInputTrackId: 'route-prev',
        expectedMidiInputTrackId: 't1',
        midiInputOwnerId: 'owner-prev',
        expectedMidiInputOwnerId: 'owner-fwd',
    },
};
const armRedo: ArmAction = {
    type: 'armTrack',
    payload: { trackId: 't1', armed: true, expectedArmed: false, midiInputOwnerId: 'owner-fwd' },
};
const armBase: HandlerSessionActionEntry = { action: armForward, inverseAction: armInverse, redoAction: armRedo };

const soloForward: SoloAction = { type: 'soloTrack', payload: { trackId: 't1', soloed: true, expectedSoloed: false } };
const soloInverse: SoloAction = {
    type: 'soloTrack',
    payload: { trackId: 't1', soloed: false, expectedSoloed: true },
};
const soloRedo: SoloAction = { type: 'soloTrack', payload: { trackId: 't1', soloed: true, expectedSoloed: false } };
const soloBase: HandlerSessionActionEntry = { action: soloForward, inverseAction: soloInverse, redoAction: soloRedo };

const gainForward: GainAction = { type: 'setTrackGain', payload: { trackId: 't1', gain: 0.5, expectedGain: 1 } };
const gainInverse: GainAction = { type: 'setTrackGain', payload: { trackId: 't1', gain: 1, expectedGain: 0.5 } };
const gainRedo: GainAction = { type: 'setTrackGain', payload: { trackId: 't1', gain: 0.5, expectedGain: 1 } };
const gainBase: HandlerSessionActionEntry = { action: gainForward, inverseAction: gainInverse, redoAction: gainRedo };

const panForward: PanAction = { type: 'setTrackPan', payload: { trackId: 't1', pan: -0.5, expectedPan: 0.5 } };
const panInverse: PanAction = { type: 'setTrackPan', payload: { trackId: 't1', pan: 0.5, expectedPan: -0.5 } };
const panRedo: PanAction = { type: 'setTrackPan', payload: { trackId: 't1', pan: -0.5, expectedPan: 0.5 } };
const panBase: HandlerSessionActionEntry = { action: panForward, inverseAction: panInverse, redoAction: panRedo };

function gainLegMissingExpected(): GainAction {
    const payload = { trackId: 't1', gain: 1, expectedGain: 0.5 };
    Reflect.deleteProperty(payload, 'expectedGain');
    return { type: 'setTrackGain', payload };
}

function gainRedoMissingExpected(): GainAction {
    const payload = { trackId: 't1', gain: 0.5, expectedGain: 1 };
    Reflect.deleteProperty(payload, 'expectedGain');
    return { type: 'setTrackGain', payload };
}

function panRedoMissingExpected(): PanAction {
    const payload = { trackId: 't1', pan: -0.5, expectedPan: 0.5 };
    Reflect.deleteProperty(payload, 'expectedPan');
    return { type: 'setTrackPan', payload };
}

function panLegMissingExpected(): PanAction {
    const payload = { trackId: 't1', pan: 0.5, expectedPan: 0.5 };
    Reflect.deleteProperty(payload, 'expectedPan');
    return { type: 'setTrackPan', payload };
}

const armForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    {
        name: 'unguarded inverse missing expectedArmed',
        entry: { ...armBase, inverseAction: { type: 'armTrack', payload: { trackId: 't1', armed: false } } },
    },
    {
        name: 'unguarded redo missing expectedArmed',
        entry: { ...armBase, redoAction: { type: 'armTrack', payload: { trackId: 't1', armed: true } } },
    },
    {
        name: 'cross-track inverse',
        entry: { ...armBase, inverseAction: { ...armInverse, payload: { ...armInverse.payload, trackId: 'other' } } },
    },
    {
        name: 'cross-track redo',
        entry: { ...armBase, redoAction: { ...armRedo, payload: { ...armRedo.payload, trackId: 'other' } } },
    },
    {
        name: 'wrong inverse arm guard',
        entry: {
            ...armBase,
            inverseAction: { ...armInverse, payload: { ...armInverse.payload, expectedArmed: false } },
        },
    },
    {
        name: 'wrong redo arm guard',
        entry: { ...armBase, redoAction: { ...armRedo, payload: { ...armRedo.payload, expectedArmed: true } } },
    },
    {
        name: 'inverse route guard omitted',
        entry: {
            ...armBase,
            inverseAction: { ...armInverse, payload: { ...armInverse.payload, expectedMidiInputTrackId: undefined } },
        },
    },
    {
        name: 'wrong inverse route guard value',
        entry: {
            ...armBase,
            inverseAction: {
                ...armInverse,
                payload: { ...armInverse.payload, expectedMidiInputTrackId: 'route-other' },
            },
        },
    },
    {
        name: 'mismatched inverse type',
        entry: { ...armBase, inverseAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: false } } },
    },
    {
        name: 'mismatched redo type',
        entry: {
            ...armBase,
            redoAction: { type: 'muteTrack', payload: { trackId: 't1', muted: true, expectedMuted: false } },
        },
    },
    { name: 'null inverse with redo', entry: { ...armBase, inverseAction: null } },
    {
        name: 'wrong forward type',
        entry: { ...armBase, action: { type: 'soloTrack', payload: { trackId: 't1', soloed: true } } },
    },
];

const soloForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    {
        name: 'guarded forward with unguarded inverse',
        entry: { ...soloBase, inverseAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: false } } },
    },
    {
        name: 'guarded forward with unguarded redo',
        entry: { ...soloBase, redoAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: true } } },
    },
    {
        name: 'cross-track inverse',
        entry: {
            ...soloBase,
            inverseAction: { type: 'soloTrack', payload: { trackId: 'other', soloed: false, expectedSoloed: true } },
        },
    },
    {
        name: 'cross-track redo',
        entry: {
            ...soloBase,
            redoAction: { type: 'soloTrack', payload: { trackId: 'other', soloed: true, expectedSoloed: false } },
        },
    },
    {
        name: 'wrong inverse guard',
        entry: {
            ...soloBase,
            inverseAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: false, expectedSoloed: false } },
        },
    },
    {
        name: 'wrong redo guard',
        entry: {
            ...soloBase,
            redoAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: true, expectedSoloed: true } },
        },
    },
    {
        name: 'mismatched leg type',
        entry: {
            ...soloBase,
            redoAction: { type: 'muteTrack', payload: { trackId: 't1', muted: true, expectedMuted: false } },
        },
    },
    { name: 'null inverse with redo', entry: { ...soloBase, inverseAction: null } },
    { name: 'wrong forward type', entry: { ...soloBase, action: armForward } },
];

const gainForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    { name: 'inverse missing expectedGain', entry: { ...gainBase, inverseAction: gainLegMissingExpected() } },
    { name: 'redo missing expectedGain', entry: { ...gainBase, redoAction: gainRedoMissingExpected() } },
    {
        name: 'cross-track inverse',
        entry: {
            ...gainBase,
            inverseAction: { ...gainInverse, payload: { ...gainInverse.payload, trackId: 'other' } },
        },
    },
    {
        name: 'cross-track redo',
        entry: { ...gainBase, redoAction: { ...gainRedo, payload: { ...gainRedo.payload, trackId: 'other' } } },
    },
    {
        name: 'wrong inverse gain guard',
        entry: {
            ...gainBase,
            inverseAction: { ...gainInverse, payload: { ...gainInverse.payload, expectedGain: 0.9 } },
        },
    },
    {
        name: 'wrong redo gain guard',
        entry: { ...gainBase, redoAction: { ...gainRedo, payload: { ...gainRedo.payload, expectedGain: 0.4 } } },
    },
    {
        name: 'cross-mismatched values',
        entry: { ...gainBase, inverseAction: { ...gainInverse, payload: { ...gainInverse.payload, gain: 0.75 } } },
    },
    {
        name: 'mismatched leg type with matching policy',
        entry: {
            ...gainBase,
            inverseAction: { type: 'setTrackPan', payload: { trackId: 't1', pan: 1, expectedPan: 0.5 } },
        },
    },
    { name: 'null inverse with redo', entry: { ...gainBase, inverseAction: null } },
    {
        name: 'suppressed forward with unsuppressed redo',
        entry: {
            ...gainBase,
            action: {
                type: 'setTrackGain',
                payload: { trackId: 't1', gain: 0.5, expectedGain: 1, automationRecordingPolicy: 'suppressed' },
            },
            inverseAction: {
                ...gainInverse,
                payload: { ...gainInverse.payload, automationRecordingPolicy: 'suppressed' },
            },
        },
    },
    { name: 'wrong forward type', entry: { ...gainBase, action: panForward } },
];

const panForgeryEntries: readonly { name: string; entry: HandlerSessionActionEntry }[] = [
    { name: 'inverse missing expectedPan', entry: { ...panBase, inverseAction: panLegMissingExpected() } },
    { name: 'redo missing expectedPan', entry: { ...panBase, redoAction: panRedoMissingExpected() } },
    {
        name: 'cross-track inverse',
        entry: { ...panBase, inverseAction: { ...panInverse, payload: { ...panInverse.payload, trackId: 'other' } } },
    },
    {
        name: 'cross-track redo',
        entry: { ...panBase, redoAction: { ...panRedo, payload: { ...panRedo.payload, trackId: 'other' } } },
    },
    {
        name: 'wrong inverse pan guard',
        entry: { ...panBase, inverseAction: { ...panInverse, payload: { ...panInverse.payload, expectedPan: -0.2 } } },
    },
    {
        name: 'wrong redo pan guard',
        entry: { ...panBase, redoAction: { ...panRedo, payload: { ...panRedo.payload, expectedPan: 0.2 } } },
    },
    {
        name: 'mismatched leg type with matching policy',
        entry: {
            ...panBase,
            inverseAction: { type: 'setTrackGain', payload: { trackId: 't1', gain: 0.5, expectedGain: 1 } },
        },
    },
    { name: 'null inverse with redo', entry: { ...panBase, inverseAction: null } },
    {
        name: 'unsuppressed forward with suppressed inverse',
        entry: {
            ...panBase,
            inverseAction: {
                ...panInverse,
                payload: { ...panInverse.payload, automationRecordingPolicy: 'suppressed' },
            },
        },
    },
    { name: 'wrong forward type', entry: { ...panBase, action: gainForward } },
];

describe('track forward session entry validators (#9526)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getMidiInputTrack.mockReturnValue('route-prev');
        mocks.getMidiInputTrackOwnerId.mockReturnValue('owner-prev');
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', kind: 'midi', armed: false, soloed: false, gain: 1, pan: 0.5 }],
        });
    });

    it('defines validateSessionEntry on all four track handlers', () => {
        expect(handleArmTrack.validateSessionEntry).toBeDefined();
        expect(handleSoloTrack.validateSessionEntry).toBeDefined();
        expect(handleSetTrackGain.validateSessionEntry).toBeDefined();
        expect(handleSetTrackPan.validateSessionEntry).toBeDefined();
    });

    it('accepts genuine armTrack describe entries across route, guard, mint, and missing-track branches', () => {
        expect(handleArmTrack.validateSessionEntry?.(armDescribedEntry(armForward))).toBe(true);
        expect(
            handleArmTrack.validateSessionEntry?.(
                armDescribedEntry({
                    type: 'armTrack',
                    payload: {
                        trackId: 't1',
                        armed: true,
                        expectedArmed: false,
                        midiInputTrackId: 'route-new',
                        expectedMidiInputTrackId: 'route-prev',
                        midiInputOwnerId: null,
                        expectedMidiInputOwnerId: 'owner-prev',
                    },
                })
            )
        ).toBe(true);
        expect(
            handleArmTrack.validateSessionEntry?.(
                armDescribedEntry({ type: 'armTrack', payload: { trackId: 't1', armed: false } })
            )
        ).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        expect(
            handleArmTrack.validateSessionEntry?.(
                armDescribedEntry({ type: 'armTrack', payload: { trackId: 't1', armed: true, expectedArmed: false } })
            )
        ).toBe(true);
    });

    it('accepts typed literal armTrack entries including inverseAction null without redoAction', () => {
        const entry: HandlerSessionActionEntry = armBase;
        const missingEntry: HandlerSessionActionEntry = { action: armForward, inverseAction: null };
        expect(handleArmTrack.validateSessionEntry?.(entry)).toBe(true);
        expect(handleArmTrack.validateSessionEntry?.(missingEntry)).toBe(true);
    });

    it.each(armForgeryEntries)('rejects forged armTrack entry: $name', ({ entry }) => {
        expect(handleArmTrack.validateSessionEntry?.(entry)).toBe(false);
    });

    it('accepts genuine soloTrack manual, guarded, and missing-track describe entries', () => {
        expect(
            handleSoloTrack.validateSessionEntry?.(
                soloDescribedEntry({ type: 'soloTrack', payload: { trackId: 't1', soloed: true } })
            )
        ).toBe(true);
        expect(handleSoloTrack.validateSessionEntry?.(soloDescribedEntry(soloForward))).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        expect(
            handleSoloTrack.validateSessionEntry?.(
                soloDescribedEntry({
                    type: 'soloTrack',
                    payload: { trackId: 't1', soloed: true, expectedSoloed: false },
                })
            )
        ).toBe(true);
    });

    it('rejects forged unguarded solo mixtures and swapped manual redo values', () => {
        const manualEntry: HandlerSessionActionEntry = {
            action: { type: 'soloTrack', payload: { trackId: 't1', soloed: true } },
            inverseAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: false } },
            redoAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: true } },
        };
        const guardedOnManual: HandlerSessionActionEntry = {
            ...manualEntry,
            inverseAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: false, expectedSoloed: true } },
        };
        const wrongManualRedo: HandlerSessionActionEntry = {
            ...manualEntry,
            redoAction: { type: 'soloTrack', payload: { trackId: 't1', soloed: false } },
        };
        expect(handleSoloTrack.validateSessionEntry?.(manualEntry)).toBe(true);
        expect(handleSoloTrack.validateSessionEntry?.(guardedOnManual)).toBe(false);
        expect(handleSoloTrack.validateSessionEntry?.(wrongManualRedo)).toBe(false);
    });

    it.each(soloForgeryEntries)('rejects forged soloTrack entry: $name', ({ entry }) => {
        expect(handleSoloTrack.validateSessionEntry?.(entry)).toBe(false);
    });

    it('accepts genuine setTrackGain describe entries across level forms, clamp, policy, and null branches', () => {
        expect(handleSetTrackGain.validateSessionEntry?.(gainDescribedEntry(gainForward))).toBe(true);
        expect(
            handleSetTrackGain.validateSessionEntry?.(
                gainDescribedEntry({ type: 'setTrackGain', payload: { trackId: 't1', gainDb: -6, expectedGain: 1 } })
            )
        ).toBe(true);
        expect(
            handleSetTrackGain.validateSessionEntry?.(
                gainDescribedEntry({
                    type: 'setTrackGain',
                    payload: { trackId: 't1', deltaDb: -3, expectedGain: 1, automationRecordingPolicy: 'suppressed' },
                })
            )
        ).toBe(true);
        expect(
            handleSetTrackGain.validateSessionEntry?.(
                gainDescribedEntry({ type: 'setTrackGain', payload: { trackId: 't1', gain: 20, expectedGain: 1 } })
            )
        ).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        expect(handleSetTrackGain.validateSessionEntry?.(gainDescribedEntry(gainForward))).toBe(true);
        expect(
            handleSetTrackGain.validateSessionEntry?.(
                gainDescribedEntry({ type: 'setTrackGain', payload: { trackId: 't1', expectedGain: 1 } })
            )
        ).toBe(true);
    });

    it('preserves automationRecordingPolicy agreement checks on setTrackGain', () => {
        const entry: HandlerSessionActionEntry = {
            action: {
                type: 'setTrackGain',
                payload: { trackId: 't1', gain: 0.5, expectedGain: 1, automationRecordingPolicy: 'suppressed' },
            },
            inverseAction: {
                type: 'setTrackGain',
                payload: { trackId: 't1', gain: 1, expectedGain: 0.5, automationRecordingPolicy: 'suppressed' },
            },
            redoAction: {
                type: 'setTrackGain',
                payload: { trackId: 't1', gain: 0.5, expectedGain: 1, automationRecordingPolicy: 'suppressed' },
            },
        };
        const mismatch: HandlerSessionActionEntry = {
            ...entry,
            inverseAction: { type: 'setTrackGain', payload: { trackId: 't1', gain: 1, expectedGain: 0.5 } },
        };
        expect(handleSetTrackGain.validateSessionEntry?.(entry)).toBe(true);
        expect(handleSetTrackGain.validateSessionEntry?.(mismatch)).toBe(false);
    });

    it.each(gainForgeryEntries)('rejects forged setTrackGain entry: $name', ({ entry }) => {
        expect(handleSetTrackGain.validateSessionEntry?.(entry)).toBe(false);
    });

    it('accepts genuine setTrackPan describe entries including clamping, policy, and null-inverse branches', () => {
        expect(handleSetTrackPan.validateSessionEntry?.(panDescribedEntry(panForward))).toBe(true);
        expect(
            handleSetTrackPan.validateSessionEntry?.(
                panDescribedEntry({
                    type: 'setTrackPan',
                    payload: { trackId: 't1', pan: -20, expectedPan: 0.5, automationRecordingPolicy: 'suppressed' },
                })
            )
        ).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 't1', kind: 'vca', pan: 0 }] });
        expect(handleSetTrackPan.validateSessionEntry?.(panDescribedEntry(panForward))).toBe(true);
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });
        expect(handleSetTrackPan.validateSessionEntry?.(panDescribedEntry(panForward))).toBe(true);
    });

    it('keeps accepting inverseAction null with matching suppressed policy on setTrackPan', () => {
        const entry: HandlerSessionActionEntry = {
            action: {
                type: 'setTrackPan',
                payload: { trackId: 't1', pan: -0.5, expectedPan: 0, automationRecordingPolicy: 'suppressed' },
            },
            inverseAction: null,
        };
        expect(handleSetTrackPan.validateSessionEntry?.(entry)).toBe(true);
    });

    it.each(panForgeryEntries)('rejects forged setTrackPan entry: $name', ({ entry }) => {
        expect(handleSetTrackPan.validateSessionEntry?.(entry)).toBe(false);
    });
});
