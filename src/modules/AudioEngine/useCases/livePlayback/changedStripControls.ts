import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type LiveAutomationWriterPass } from './nativeLiveAutomationWriterState';

type Inputs = LiveAutomationWriterPass['inputs'];
type StripControl = NonNullable<Inputs['inheritedStripControls']>[number];
type VcaControl = NonNullable<Inputs['inheritedVcaControls']>[number];
type SendSoloGate = NonNullable<Inputs['inheritedSendSoloGates']>[number];
type StripValue = Inputs['strips'] extends ReadonlyMap<string, infer V> ? V : never;
type VcaMap = NonNullable<Inputs['vcas']>;
type SendSoloGateMap = NonNullable<Inputs['sendSoloGates']>;

function collectVcaCreatesAndUpdates(input: {
    beforeVcas: VcaMap;
    afterVcas: VcaMap;
    inheritedVcaControls: readonly VcaControl[];
    controls: AudioGraphCommand[];
    vcaFaders: Set<string>;
    submittedVcaControls: VcaControl[];
}): void {
    const { beforeVcas, afterVcas, inheritedVcaControls, controls, vcaFaders, submittedVcaControls } = input;
    const mayStillApply = (vcaId: string, control: VcaControl['control']) =>
        inheritedVcaControls.some((pending) => pending.vcaId === vcaId && pending.control === control);
    for (const [vcaId, next] of afterVcas) {
        const old = beforeVcas.get(vcaId);
        if (!old) {
            controls.push({
                kind: 'create-vca-track',
                vcaId,
                name: next.name,
                gain: next.gain,
                muted: next.muted,
                soloed: next.soloed,
            });
            continue;
        }
        if (old.gain !== next.gain || mayStillApply(vcaId, 'gain')) {
            controls.push({ kind: 'set-vca-multiplier', vcaId, multiplier: next.gain });
            vcaFaders.add(vcaId);
            submittedVcaControls.push({ vcaId, control: 'gain' });
        }
        if (old.muted !== next.muted || mayStillApply(vcaId, 'muted')) {
            controls.push({ kind: 'set-vca-mute', vcaId, muted: next.muted });
            submittedVcaControls.push({ vcaId, control: 'muted' });
        }
        if (old.soloed !== next.soloed || mayStillApply(vcaId, 'soloed')) {
            controls.push({ kind: 'set-vca-solo', vcaId, soloed: next.soloed });
            submittedVcaControls.push({ vcaId, control: 'soloed' });
        }
    }
}

function collectVcaRemovals(beforeVcas: VcaMap, afterVcas: VcaMap, controls: AudioGraphCommand[]): void {
    for (const vcaId of beforeVcas.keys()) {
        if (!afterVcas.has(vcaId)) {
            controls.push({ kind: 'remove-vca-track', vcaId });
        }
    }
}

function collectStripSoloControls(input: {
    trackId: string;
    old: StripValue;
    next: StripValue;
    mayStillApply: (control: StripControl['control']) => boolean;
    controls: AudioGraphCommand[];
    submitted: StripControl[];
}): void {
    const { trackId, old, next, mayStillApply, controls, submitted } = input;
    const oldSoloed = Boolean(old.soloed);
    const nextSoloed = Boolean(next.soloed);
    if (oldSoloed !== nextSoloed || mayStillApply('soloed')) {
        controls.push({ kind: 'set-strip-solo', trackId, soloed: nextSoloed });
        submitted.push({ trackId, control: 'soloed' });
    }
    const oldSoloSafe = Boolean(old.soloSafe);
    const nextSoloSafe = Boolean(next.soloSafe);
    if (oldSoloSafe !== nextSoloSafe || mayStillApply('soloSafe')) {
        controls.push({ kind: 'set-strip-solo-safe', trackId, soloSafe: nextSoloSafe });
        submitted.push({ trackId, control: 'soloSafe' });
    }
}

function collectStripVcaAndSoloControls(input: {
    trackId: string;
    old: StripValue;
    next: StripValue;
    mayStillApply: (control: StripControl['control']) => boolean;
    controls: AudioGraphCommand[];
    submitted: StripControl[];
}): void {
    const { trackId, old, next, mayStillApply, controls, submitted } = input;
    const oldVcaId = old.vcaId ?? null;
    const nextVcaId = next.vcaId ?? null;
    if (oldVcaId !== nextVcaId || mayStillApply('vcaId')) {
        controls.push({ kind: 'set-strip-vca-assignment', trackId, vcaId: nextVcaId });
        submitted.push({ trackId, control: 'vcaId' });
    }
    collectStripSoloControls(input);
}

function collectSingleStripControls(input: {
    trackId: string;
    old: StripValue;
    next: StripValue;
    inherited: readonly StripControl[];
    positionSeconds: number;
    controls: AudioGraphCommand[];
    faders: Set<string>;
    submitted: StripControl[];
}): void {
    const { trackId, old, next, inherited, positionSeconds, controls, faders, submitted } = input;
    const mayStillApply = (control: StripControl['control']) =>
        inherited.some((pending) => pending.trackId === trackId && pending.control === control);
    collectStripVcaAndSoloControls({ trackId, old, next, mayStillApply, controls, submitted });
    if (old.multiplier !== next.multiplier || mayStillApply('multiplier')) {
        controls.push({ kind: 'set-strip-vca-multiplier', trackId, multiplier: next.multiplier });
        submitted.push({ trackId, control: 'multiplier' });
        faders.add(trackId);
    }
    if (old.gain !== next.gain) {
        faders.add(trackId);
    }
    for (const kind of ['track-solo-gate', 'track-mute-gate'] as const) {
        const control = kind === 'track-solo-gate' ? 'soloGated' : 'muted';
        if (old[control] !== next[control] || mayStillApply(control)) {
            controls.push({
                kind: 'write-parameter',
                target: { kind, trackId },
                write: { shape: 'step', time: positionSeconds, value: next[control] ? 0 : 1 },
            });
            submitted.push({ trackId, control });
        }
    }
    const oldDirectOutputMuted = Boolean(old.directOutputMuted);
    const nextDirectOutputMuted = Boolean(next.directOutputMuted);
    if (oldDirectOutputMuted !== nextDirectOutputMuted || mayStillApply('directOutputMuted')) {
        controls.push({
            kind: 'write-parameter',
            target: { kind: 'track-direct-output-gate', trackId },
            write: { shape: 'step', time: positionSeconds, value: nextDirectOutputMuted ? 0 : 1 },
        });
        submitted.push({ trackId, control: 'directOutputMuted' });
    }
}

function collectSendSoloGates(input: {
    beforeSendSoloGates: SendSoloGateMap;
    afterSendSoloGates: SendSoloGateMap;
    inheritedSendSoloGates: readonly SendSoloGate[];
    positionSeconds: number;
    controls: AudioGraphCommand[];
    submittedSendSoloGates: SendSoloGate[];
}): void {
    const {
        beforeSendSoloGates,
        afterSendSoloGates,
        inheritedSendSoloGates,
        positionSeconds,
        controls,
        submittedSendSoloGates,
    } = input;
    const mayStillApplySend = (trackId: string, busId: string) =>
        inheritedSendSoloGates.some((pending) => pending.trackId === trackId && pending.busId === busId);
    for (const [send, nextGated] of afterSendSoloGates) {
        if ((beforeSendSoloGates.get(send) ?? false) !== nextGated || mayStillApplySend(send.trackId, send.busId)) {
            controls.push({
                kind: 'write-parameter',
                target: { kind: 'track-send-solo-gate', trackId: send.trackId, busId: send.busId },
                write: { shape: 'step', time: positionSeconds, value: nextGated ? 0 : 1 },
            });
            submittedSendSoloGates.push({ trackId: send.trackId, busId: send.busId });
        }
    }
}

/** Reconcile accepted values and controls an unanswered batch may still apply. */
export function changedStripControls({
    before,
    after,
    beforeVcas = new Map(),
    afterVcas = new Map(),
    inherited,
    inheritedVcaControls = [],
    beforeSendSoloGates = new Map(),
    afterSendSoloGates = new Map(),
    inheritedSendSoloGates = [],
    positionSeconds,
}: Readonly<{
    before: Inputs['strips'];
    after: Inputs['strips'];
    beforeVcas?: VcaMap;
    afterVcas?: VcaMap;
    inherited: readonly StripControl[];
    inheritedVcaControls?: readonly VcaControl[];
    beforeSendSoloGates?: SendSoloGateMap;
    afterSendSoloGates?: SendSoloGateMap;
    inheritedSendSoloGates?: readonly SendSoloGate[];
    positionSeconds: number;
}>): Readonly<{
    controls: AudioGraphCommand[];
    faders: Set<string>;
    vcaFaders: Set<string>;
    submitted: readonly StripControl[];
    submittedVcaControls: readonly VcaControl[];
    submittedSendSoloGates: readonly SendSoloGate[];
}> {
    const controls: AudioGraphCommand[] = [];
    const faders = new Set<string>();
    const vcaFaders = new Set<string>();
    const submitted: StripControl[] = [];
    const submittedVcaControls: VcaControl[] = [];
    const submittedSendSoloGates: SendSoloGate[] = [];

    collectVcaCreatesAndUpdates({
        beforeVcas,
        afterVcas,
        inheritedVcaControls,
        controls,
        vcaFaders,
        submittedVcaControls,
    });

    for (const [trackId, next] of after) {
        const old = before.get(trackId);
        if (!old) {
            continue;
        }
        collectSingleStripControls({ trackId, old, next, inherited, positionSeconds, controls, faders, submitted });
    }

    collectVcaRemovals(beforeVcas, afterVcas, controls);
    collectSendSoloGates({
        beforeSendSoloGates,
        afterSendSoloGates,
        inheritedSendSoloGates,
        positionSeconds,
        controls,
        submittedSendSoloGates,
    });

    return { controls, faders, vcaFaders, submitted, submittedVcaControls, submittedSendSoloGates };
}
