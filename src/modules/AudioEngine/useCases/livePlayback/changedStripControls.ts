import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type LiveAutomationWriterPass } from './nativeLiveAutomationWriterState';

type Inputs = LiveAutomationWriterPass['inputs'];
type StripControl = NonNullable<Inputs['inheritedStripControls']>[number];
type VcaMap = NonNullable<Inputs['vcas']>;

function collectVcaCreatesAndUpdates(
    beforeVcas: VcaMap,
    afterVcas: VcaMap,
    controls: AudioGraphCommand[],
    vcaFaders: Set<string>
): void {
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
        if (old.gain !== next.gain) {
            controls.push({ kind: 'set-vca-multiplier', vcaId, multiplier: next.gain });
            vcaFaders.add(vcaId);
        }
        if (old.muted !== next.muted) {
            controls.push({ kind: 'set-vca-mute', vcaId, muted: next.muted });
        }
        if (old.soloed !== next.soloed) {
            controls.push({ kind: 'set-vca-solo', vcaId, soloed: next.soloed });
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

/** Reconcile accepted values and controls an unanswered batch may still apply. */
export function changedStripControls({
    before,
    after,
    beforeVcas = new Map(),
    afterVcas = new Map(),
    inherited,
    positionSeconds,
}: Readonly<{
    before: Inputs['strips'];
    after: Inputs['strips'];
    beforeVcas?: VcaMap;
    afterVcas?: VcaMap;
    inherited: readonly StripControl[];
    positionSeconds: number;
}>): Readonly<{
    controls: AudioGraphCommand[];
    faders: Set<string>;
    vcaFaders: Set<string>;
    submitted: readonly StripControl[];
}> {
    const controls: AudioGraphCommand[] = [];
    const faders = new Set<string>();
    const vcaFaders = new Set<string>();
    const submitted: StripControl[] = [];

    collectVcaCreatesAndUpdates(beforeVcas, afterVcas, controls, vcaFaders);

    for (const [trackId, next] of after) {
        const old = before.get(trackId);
        if (!old) {
            continue;
        }
        const mayStillApply = (control: StripControl['control']) =>
            inherited.some((pending) => pending.trackId === trackId && pending.control === control);
        const oldVcaId = old.vcaId ?? null;
        const nextVcaId = next.vcaId ?? null;
        if (oldVcaId !== nextVcaId || mayStillApply('vcaId')) {
            controls.push({ kind: 'set-strip-vca-assignment', trackId, vcaId: nextVcaId });
            submitted.push({ trackId, control: 'vcaId' });
        }
        const oldSoloed = old.soloed ?? false;
        const nextSoloed = next.soloed ?? false;
        if (oldSoloed !== nextSoloed || mayStillApply('soloed')) {
            controls.push({ kind: 'set-strip-solo', trackId, soloed: nextSoloed });
            submitted.push({ trackId, control: 'soloed' });
        }
        const oldSoloSafe = old.soloSafe ?? false;
        const nextSoloSafe = next.soloSafe ?? false;
        if (oldSoloSafe !== nextSoloSafe || mayStillApply('soloSafe')) {
            controls.push({ kind: 'set-strip-solo-safe', trackId, soloSafe: nextSoloSafe });
            submitted.push({ trackId, control: 'soloSafe' });
        }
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
            const wasClosed = old[control];
            const closed = next[control];
            if (wasClosed !== closed || mayStillApply(control)) {
                controls.push({
                    kind: 'write-parameter',
                    target: { kind, trackId },
                    write: { shape: 'step', time: positionSeconds, value: closed ? 0 : 1 },
                });
                submitted.push({ trackId, control });
            }
        }
    }

    collectVcaRemovals(beforeVcas, afterVcas, controls);

    return { controls, faders, vcaFaders, submitted };
}
