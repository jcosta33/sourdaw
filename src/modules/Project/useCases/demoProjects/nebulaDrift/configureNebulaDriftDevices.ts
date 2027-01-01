import { applyPreset } from '../demoUtils/applyPreset';

import { bpm } from './nebulaDriftConstants';

import type { Track } from '#/modules/Arrangement/stores';
import type { NebulaDriftTracks } from './createNebulaDriftTracks';

type Device = Track['devices'][number];

function levainDevice(overrides: Record<string, number> = {}): Device {
    return {
        id: `dev-${crypto.randomUUID()}`,
        name: 'Levain',
        type: 'levain',
        bypassed: false,
        parameterValues: {
            masterGain: 1,
            humanize: 0.62,
            vibratoDepth: 0.14,
            legatoEnabled: 1,
            autoDivisi: 0,
            ensembleTiming: 1,
            ...overrides,
        },
    };
}

function addDev(time: { devices?: Device[] }, type: string, name: string, params: Record<string, number>): void {
    const device: Device = {
        id: `dev-${crypto.randomUUID()}`,
        name,
        type,
        bypassed: false,
        parameterValues: params,
    };
    if (time.devices === undefined) {
        time.devices = [device];
        return;
    }
    time.devices = [...time.devices, device];
}

function configureToasterDevice(track: Track): void {
    track.devices = [
        {
            id: `toaster-${crypto.randomUUID()}`,
            name: 'Toaster',
            type: 'toaster',
            bypassed: false,
            parameterValues: {
                masterGain: 1.35,
                reverbMix: 0.22,
                delayMix: 0.08,
                swing: 0.08,
            },
        },
    ];
}

function applyNebulaPresets(nebula: NebulaDriftTracks): void {
    applyPreset(nebula.tSubDrone, 'fermenter-dark-drone');
    applyPreset(nebula.tDarkMist, 'fermenter-ambient-texture');
    applyPreset(nebula.tGrainHaze, 'fermenter-grain-cloud');
    // Grain Haze has 9 automation lanes (CPU-heavy), making it a natural freeze
    // candidate — but a demo cannot bake a real rendered buffer, and pointing
    // freezeState at a buffer id that was never written to audioBufferCache makes
    // every export of this demo emit a "missing audio buffer" warning and drop the
    // track to silence (renderOffline / offlineRender skip clip scheduling for a
    // frozen track, then read the absent buffer). Ship it unfrozen so the track
    // plays and exports from its live clips.
    nebula.tGrainHaze.frozen = false;
    nebula.tGrainHaze.freezeState = { status: 'unfrozen' };
    applyPreset(nebula.tEtherealVeil, 'fermenter-ethereal-pad');
    applyPreset(nebula.tSweepHorizon, 'fermenter-sem-sweep');
    applyPreset(nebula.tWarmHalo, 'fermenter-warm-pad');
    applyPreset(nebula.tRisingMist, 'fermenter-mseg-pad');
    applyPreset(nebula.tWildDrift, 'fermenter-chaos-drift');

    applyPreset(nebula.tGrainStutter, 'fermenter-grain-stutter');
    applyPreset(nebula.tMetalTick, 'fermenter-metallic-perc');
    applyPreset(nebula.tPluckA, 'fermenter-pluck-lead');
    applyPreset(nebula.tBellDust, 'fermenter-fm-bell');
    applyPreset(nebula.tSeqRipple, 'fermenter-fm-bass');

    applyPreset(nebula.tLeadMoog, 'fermenter-sitar');
    applyPreset(nebula.tLeadSync, 'fermenter-fm-organ');
    applyPreset(nebula.tBassGroove, 'fermenter-reese-bass');
}

function configureLevain(nebula: NebulaDriftTracks): void {
    nebula.tLevHigh.devices = [levainDevice({ vibratoDepth: 0.24, humanize: 0.55 })];
    nebula.tLevMid.devices = [levainDevice({ vibratoDepth: 0.11, humanize: 0.68 })];
    nebula.tLevLow.devices = [levainDevice({ vibratoDepth: 0.07, humanize: 0.58 })];
    nebula.tLevCall.devices = [levainDevice({ vibratoDepth: 0.2, humanize: 0.72 })];
    nebula.tLevAnswer.devices = [levainDevice({ vibratoDepth: 0.26, humanize: 0.64 })];

    // Harmony auto-transpose on Levain High — follows the chord track
    nebula.tLevHigh.followChordTrack = true;
}

function configureKeysAndBuses(nebula: NebulaDriftTracks): void {
    // Soft keys for sparse dreamy chord roots.
    nebula.tGrandCrystal.devices = [
        {
            id: `keys-${crypto.randomUUID()}`,
            name: 'Soft Keys',
            type: 'builtin-synth',
            bypassed: false,
            parameterValues: { waveform: 1, attack: 0.04, release: 0.8, filterCutoff: 2600, gain: 0.32 },
        },
    ];

    // Crumbs — granular micro-stabs
    nebula.tCrumbsHaze.devices = [
        {
            id: `dev-${crypto.randomUUID()}`,
            name: 'Crumbs',
            type: 'builtin-crumbs',
            bypassed: false,
            parameterValues: { masterGain: 0.62, attack: 0.004, decay: 0.22, sustain: 0.3, release: 0.35 },
        },
    ];

    // Space Bus — dutch-oven (Proof Chamber) algorithmic reverb
    nebula.tSpaceBus.devices = [
        {
            id: `dev-${crypto.randomUUID()}`,
            name: 'Proof Chamber',
            type: 'dutch-oven',
            bypassed: false,
            parameterValues: {
                fdn_damping_version: 2,
                mix: 1, // fully wet — the bus IS the reverb return
                decay: 0.78,
                damping: 0.32,
                predelay: 28,
                size: 0.88,
                mod_rate: 0.35,
                mod_depth: 0.45,
                diffusion: 0.82,
                high_cut: 9500,
                low_cut: 120,
                width: 1.6,
                shimmer: 1,
                shimmer_amount: 0.18,
            },
        },
    ];

    // Delay Bus — faust tape delay at 3/4 of a beat (76 BPM → 0.789 s/beat × 0.75)
    const delayBeats = 0.75;
    const beatSeconds = 60 / bpm;
    nebula.tDelayBus.devices = [
        {
            id: `dev-${crypto.randomUUID()}`,
            name: 'Tape Delay',
            type: 'faust-tape-delay',
            bypassed: false,
            parameterValues: {
                delay: delayBeats * beatSeconds,
                feedback: 0.5,
                dry_wet: 1,
            },
        },
    ];
}

function configureMaster(masterTrack: Track): void {
    addDev(masterTrack, 'builtin-eq', 'Master Tilt', {
        'eq-low-gain': 1.1,
        'eq-low-freq': 88,
        'eq-low-q': 0.72,
        'eq-mid-gain': -0.9,
        'eq-mid-freq': 440,
        'eq-mid-q': 1.05,
        'eq-high-gain': 1.6,
        'eq-high-freq': 10500,
        'eq-high-q': 0.62,
    });
    addDev(masterTrack, 'builtin-compressor', 'Glue', {
        'comp-auto-makeup': 1,
        'comp-threshold': -14,
        'comp-ratio': 2.4,
        'comp-attack': 35,
        'comp-release': 260,
        'comp-knee': 16,
        'comp-makeup': 1.8,
    });
    addDev(masterTrack, 'builtin-stereo-widener', 'Width', {
        'width-mono-bass-steep': 1,
        'width-amount': 1.2,
        'width-mid': 0.06,
        'width-side': 1.38,
        'width-mono-bass': 155,
    });
    addDev(masterTrack, 'builtin-limiter', 'Ceiling', { 'lim-auto-makeup': 1, 'lim-threshold': -0.9 });
    addDev(masterTrack, 'builtin-lufs-meter', 'LUFS', { 'lufs-target': -15 });
}

function configureDroneFx(nebula: NebulaDriftTracks): void {
    // Drones + motion FX
    addDev(nebula.tGrainHaze, 'builtin-autopan', 'Grain Orbit', { 'autopan-rate': 0.06, 'autopan-depth': 0.75 });
    addDev(nebula.tGrainHaze, 'builtin-chorus', 'Grain Choir', {
        'chorus-rate': 0.14,
        'chorus-depth': 11,
        'chorus-feedback': 0.28,
        'chorus-mix': 0.42,
    });
    addDev(nebula.tGrainHaze, 'builtin-tremolo', 'Helicopter Chop', {
        'trem-rate': 6.5,
        'trem-depth': 0.5,
        'trem-shape': 1,
    });
    addDev(nebula.tEtherealVeil, 'builtin-tremolo', 'Veil Chop', {
        'trem-rate': 3.2,
        'trem-depth': 0.38,
        'trem-shape': 1,
    });
    addDev(nebula.tEtherealVeil, 'builtin-reverb', 'Veil Hall', {
        'rev-size': 0.94,
        'rev-decay': 5.8,
        'rev-damping': 0.16,
        'rev-mix': 0.34,
    });
    addDev(nebula.tSweepHorizon, 'builtin-phaser', 'Sweep Phase', {
        'phaser-rate': 0.05,
        'phaser-depth': 0.82,
        'phaser-feedback': 0.52,
        'phaser-stages': 6,
    });
}

function configureMotionFx(nebula: NebulaDriftTracks): void {
    addDev(nebula.tWarmHalo, 'builtin-delay', 'Halo Echo', {
        'delay-time': 444,
        'delay-feedback': 0.48,
        'delay-mix': 0.26,
    });
    addDev(nebula.tWildDrift, 'builtin-delay', 'Chaos Taps', {
        'delay-time': 333,
        'delay-feedback': 0.58,
        'delay-mix': 0.32,
    });
    addDev(nebula.tWildDrift, 'builtin-reverb', 'Chaos Space', {
        'rev-size': 0.9,
        'rev-decay': 4.5,
        'rev-damping': 0.22,
        'rev-mix': 0.3,
    });
    addDev(nebula.tDarkMist, 'builtin-filter', 'Mist Shaper', {
        'filter-cutoff': 2400,
        'filter-resonance': 3.5,
        'filter-type': 0,
    });
    addDev(nebula.tDarkMist, 'builtin-tremolo', 'Mist Chop', {
        'trem-rate': 2.6,
        'trem-depth': 0.26,
        'trem-shape': 1,
    });
    addDev(nebula.tRisingMist, 'builtin-tremolo', 'Rise Pulse', {
        'trem-rate': 3.8,
        'trem-depth': 0.3,
        'trem-shape': 1,
    });
    addDev(nebula.tRisingMist, 'builtin-phaser', 'Rise Bloom', {
        'phaser-rate': 0.06,
        'phaser-depth': 0.72,
        'phaser-feedback': 0.5,
        'phaser-stages': 6,
    });
}

function configureTextureFx(nebula: NebulaDriftTracks): void {
    // Textural lane FX (aggressive modulation targets)
    addDev(nebula.tGrainStutter, 'builtin-bitcrusher', 'Stutter Crush', {
        'crush-bits': 8,
        'crush-rate': 12,
        'crush-mix': 0.22,
    });
    addDev(nebula.tGrainStutter, 'builtin-autopan', 'Stutter Pan', {
        'autopan-rate': 0.35,
        'autopan-depth': 0.85,
    });
    addDev(nebula.tMetalTick, 'builtin-delay', 'Tick Delay', {
        'delay-time': 166,
        'delay-feedback': 0.62,
        'delay-mix': 0.38,
    });
    addDev(nebula.tPluckA, 'builtin-delay', 'Pluck Dots', {
        'delay-time': 375,
        'delay-feedback': 0.45,
        'delay-mix': 0.34,
    });
    addDev(nebula.tPluckA, 'builtin-reverb', 'Pluck Cloud', {
        'rev-size': 0.78,
        'rev-decay': 3.2,
        'rev-damping': 0.28,
        'rev-mix': 0.26,
    });
    addDev(nebula.tBellDust, 'builtin-chorus', 'Bell Shimmer', {
        'chorus-rate': 0.25,
        'chorus-depth': 9,
        'chorus-mix': 0.36,
    });
    addDev(nebula.tBellDust, 'builtin-phaser', 'Bell Phase', {
        'phaser-rate': 0.12,
        'phaser-depth': 0.7,
        'phaser-feedback': 0.45,
        'phaser-stages': 5,
    });
    addDev(nebula.tSeqRipple, 'builtin-filter', 'Growl Filter', {
        'filter-cutoff': 8000,
        'filter-resonance': 4,
        'filter-type': 0,
    });
    addDev(nebula.tSeqRipple, 'builtin-distortion', 'Growl Drive', {
        'dist-drive': 2.5,
        'dist-tone': 2800,
        'dist-mix': 0.14,
    });
}

function configureLeadAndLevainFx(nebula: NebulaDriftTracks): void {
    // Leads — center-weighted space, not too wet (clarity in the mid)
    addDev(nebula.tLeadMoog, 'builtin-delay', 'Sitar Dotted', {
        'delay-time': 375,
        'delay-feedback': 0.32,
        'delay-mix': 0.18,
    });
    addDev(nebula.tLeadMoog, 'builtin-chorus', 'Sitar Width', {
        'chorus-rate': 0.45,
        'chorus-depth': 6,
        'chorus-mix': 0.22,
    });
    addDev(nebula.tLeadSync, 'builtin-reverb', 'Sync Tail', {
        'rev-size': 0.72,
        'rev-decay': 2.8,
        'rev-damping': 0.32,
        'rev-mix': 0.2,
    });
    addDev(nebula.tBassGroove, 'builtin-eq', 'Reese Pocket', {
        'eq-low-gain': 2.2,
        'eq-low-freq': 95,
        'eq-low-q': 0.9,
        'eq-mid-gain': -2.5,
        'eq-mid-freq': 280,
        'eq-mid-q': 1.4,
        'eq-high-gain': -1,
        'eq-high-freq': 3500,
        'eq-high-q': 0.8,
    });
    // Sidechain compressor on the bass — pumped from Toaster Pad 0 (kick) for an organic peak pulse
    addDev(nebula.tBassGroove, 'builtin-sidechain-compressor', 'Kick Duck', {
        'sc-comp-threshold': -22,
        'sc-comp-ratio': 2,
        'sc-comp-attack': 6,
        'sc-comp-release': 180,
        'sc-comp-makeup': 1.5,
    });

    addDev(nebula.tLevHigh, 'builtin-reverb', 'High Plate', {
        'rev-size': 0.72,
        'rev-decay': 3.6,
        'rev-damping': 0.24,
        'rev-mix': 0.26,
    });
    addDev(nebula.tLevCall, 'builtin-delay', 'Call Slap', {
        'delay-time': 500,
        'delay-feedback': 0.4,
        'delay-mix': 0.22,
    });
    addDev(nebula.tLevAnswer, 'builtin-chorus', 'Answer Double', {
        'chorus-rate': 0.22,
        'chorus-depth': 9,
        'chorus-mix': 0.32,
    });
}

export function configureNebulaDriftDevices(nebula: NebulaDriftTracks): void {
    configureToasterDevice(nebula.toasterFolder);
    applyNebulaPresets(nebula);
    configureLevain(nebula);
    configureKeysAndBuses(nebula);
    configureMaster(nebula.masterTrack);
    configureDroneFx(nebula);
    configureMotionFx(nebula);
    configureTextureFx(nebula);
    configureLeadAndLevainFx(nebula);
}
