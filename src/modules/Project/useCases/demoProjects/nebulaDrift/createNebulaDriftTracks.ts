import { createTrack } from '#/modules/Arrangement/useCases';

import { templateDeviceContent } from '../../projectTemplates/templateHelpers/templateDeviceContent';

import { NEBULA_TOASTER_PAD_COLORS } from './nebulaDriftConstants';

import type { Track } from '#/modules/Arrangement/stores';

type NebulaDriftTrackHandles = Omit<NebulaDriftTracks, 'orderedTracks'>;

export type NebulaDriftTracks = {
    masterTrack: Track;
    droneFolder: Track;
    tSubDrone: Track;
    tDarkMist: Track;
    tGrainHaze: Track;
    tEtherealVeil: Track;
    motionFolder: Track;
    tSweepHorizon: Track;
    tWarmHalo: Track;
    tRisingMist: Track;
    tWildDrift: Track;
    textureFolder: Track;
    tGrainStutter: Track;
    tMetalTick: Track;
    tPluckA: Track;
    tBellDust: Track;
    tSeqRipple: Track;
    leadFolder: Track;
    tLeadMoog: Track;
    tLeadSync: Track;
    bassFolder: Track;
    tBassGroove: Track;
    levainFolder: Track;
    tLevHigh: Track;
    tLevMid: Track;
    tLevLow: Track;
    tLevCall: Track;
    tLevAnswer: Track;
    pianoFolder: Track;
    tGrandCrystal: Track;
    tCrumbsHaze: Track;
    tSpaceBus: Track;
    tDelayBus: Track;
    toasterFolder: Track;
    toasterPadTracks: Track[];
    toasterPadNames: string[];
    orderedTracks: Track[];
};

type DroneTracks = {
    folder: Track;
    subDrone: Track;
    darkMist: Track;
    grainHaze: Track;
    etherealVeil: Track;
};

type MotionTracks = {
    folder: Track;
    sweepHorizon: Track;
    warmHalo: Track;
    risingMist: Track;
    wildDrift: Track;
};

type TextureTracks = {
    folder: Track;
    grainStutter: Track;
    metalTick: Track;
    pluck: Track;
    bellDust: Track;
    ciabattaGrowl: Track;
};

type LeadTracks = {
    folder: Track;
    leadSitar: Track;
    leadSync: Track;
};

type BassTracks = {
    folder: Track;
    bassGroove: Track;
};

type LevainTracks = {
    folder: Track;
    high: Track;
    mid: Track;
    low: Track;
    call: Track;
    answer: Track;
};

type PianoTracks = {
    folder: Track;
    grandCrystal: Track;
    crumbsHaze: Track;
};

type BusTracks = {
    spaceBus: Track;
    delayBus: Track;
};

type ToasterTracks = {
    folder: Track;
    padNames: string[];
    pads: Track[];
};

function createDroneTracks(): DroneTracks {
    const folder = createTrack({ name: '🌌 Drone Beds', kind: 'folder' });
    const subDrone = createTrack({ name: 'Sub Drone', kind: 'midi', parentId: folder.id });
    const darkMist = createTrack({ name: 'Dark Mist', kind: 'midi', parentId: folder.id });
    const grainHaze = createTrack({ name: 'Grain Haze', kind: 'midi', parentId: folder.id });
    const etherealVeil = createTrack({ name: 'Ethereal Veil', kind: 'midi', parentId: folder.id });
    return { folder, subDrone, darkMist, grainHaze, etherealVeil };
}

function createMotionTracks(): MotionTracks {
    const folder = createTrack({ name: '🔮 Motion & Texture', kind: 'folder' });
    const sweepHorizon = createTrack({ name: 'Sweep Horizon', kind: 'midi', parentId: folder.id });
    const warmHalo = createTrack({ name: 'Warm Halo', kind: 'midi', parentId: folder.id });
    const risingMist = createTrack({ name: 'Rising Mist', kind: 'midi', parentId: folder.id });
    const wildDrift = createTrack({ name: 'Wild Drift', kind: 'midi', parentId: folder.id });
    return { folder, sweepHorizon, warmHalo, risingMist, wildDrift };
}

function createTextureTracks(): TextureTracks {
    const folder = createTrack({ name: '✨ Pluck & Grain', kind: 'folder' });
    const grainStutter = createTrack({ name: 'Grain Stutter', kind: 'midi', parentId: folder.id });
    const metalTick = createTrack({ name: 'Metal Tick', kind: 'midi', parentId: folder.id });
    const pluck = createTrack({ name: 'Pluck Constellation', kind: 'midi', parentId: folder.id });
    const bellDust = createTrack({ name: 'Bell Dust', kind: 'midi', parentId: folder.id });
    const ciabattaGrowl = createTrack({ name: 'Ciabatta Growl', kind: 'midi', parentId: folder.id });
    return { folder, grainStutter, metalTick, pluck, bellDust, ciabattaGrowl };
}

function createLeadTracks(): LeadTracks {
    const folder = createTrack({ name: '🎹 Leads (Center)', kind: 'folder' });
    const leadSitar = createTrack({ name: 'Naan Sitar', kind: 'midi', parentId: folder.id });
    const leadSync = createTrack({ name: 'Lead Sync', kind: 'midi', parentId: folder.id });
    return { folder, leadSitar, leadSync };
}

function createBassTracks(): BassTracks {
    const folder = createTrack({ name: '🎸 Groove Bass', kind: 'folder' });
    const bassGroove = createTrack({ name: 'Rye Reese', kind: 'midi', parentId: folder.id });
    return { folder, bassGroove };
}

function createLevainTracks(): LevainTracks {
    const folder = createTrack({ name: '🎻 Levain Lines', kind: 'folder' });
    const high = createTrack({ name: 'Levain High', kind: 'midi', parentId: folder.id });
    const mid = createTrack({ name: 'Levain Mid', kind: 'midi', parentId: folder.id });
    const low = createTrack({ name: 'Levain Low', kind: 'midi', parentId: folder.id });
    const call = createTrack({ name: 'Levain Call', kind: 'midi', parentId: folder.id });
    const answer = createTrack({ name: 'Levain Answer', kind: 'midi', parentId: folder.id });
    return { folder, high, mid, low, call, answer };
}

function createPianoTracks(): PianoTracks {
    // ── Piano + granular texture layer ────────────────────────────────────
    const folder = createTrack({ name: '🎼 Piano & Haze', kind: 'folder' });
    const grandCrystal = createTrack({ name: 'Grand Crystal', kind: 'midi', parentId: folder.id });
    const crumbsHaze = createTrack({ name: 'Crumbs Haze', kind: 'midi', parentId: folder.id });
    return { folder, grandCrystal, crumbsHaze };
}

function createBusTracks(): BusTracks {
    // ── Send/return buses ─────────────────────────────────────────────────
    const spaceBus = createTrack({ name: 'Space Bus', kind: 'bus' });
    const delayBus = createTrack({ name: 'Delay Bus', kind: 'bus' });
    return { spaceBus, delayBus };
}

function createToasterTracks(): ToasterTracks {
    // ── Toaster: folder instrument + 16 pad children ─────────────────────────
    const folder = createTrack({ name: '⚡ Toaster Kit', kind: 'folder' });
    folder.color = 'oklch(0.39 0.024 255)';
    folder.collapsed = false;

    const padNames = templateDeviceContent.read('createNebulaDriftDemo').toasterPadNames();
    const pads = Array.from({ length: 16 }, (_, index) => {
        const child = createTrack({
            name: padNames[index] ?? `Pad ${index + 1}`,
            kind: 'midi',
            parentId: folder.id,
        });
        child.devices = [];
        child.outputId = folder.id;
        child.color = NEBULA_TOASTER_PAD_COLORS[index] ?? child.color;
        return child;
    });
    return { folder, padNames, pads };
}

function buildOrderedTracks(handles: NebulaDriftTrackHandles): Track[] {
    return [
        handles.masterTrack,
        handles.droneFolder,
        handles.tSubDrone,
        handles.tDarkMist,
        handles.tGrainHaze,
        handles.tEtherealVeil,
        handles.motionFolder,
        handles.tSweepHorizon,
        handles.tWarmHalo,
        handles.tRisingMist,
        handles.tWildDrift,
        handles.textureFolder,
        handles.tGrainStutter,
        handles.tMetalTick,
        handles.tPluckA,
        handles.tBellDust,
        handles.tSeqRipple,
        handles.leadFolder,
        handles.tLeadMoog,
        handles.tLeadSync,
        handles.bassFolder,
        handles.tBassGroove,
        handles.levainFolder,
        handles.tLevHigh,
        handles.tLevMid,
        handles.tLevLow,
        handles.tLevCall,
        handles.tLevAnswer,
        handles.pianoFolder,
        handles.tGrandCrystal,
        handles.tCrumbsHaze,
        handles.toasterFolder,
        ...handles.toasterPadTracks,
        handles.tSpaceBus,
        handles.tDelayBus,
    ];
}

export function createNebulaDriftTracks(): NebulaDriftTracks {
    const masterTrack = createTrack({ name: 'Master', kind: 'master' });
    const drone = createDroneTracks();
    const motion = createMotionTracks();
    const texture = createTextureTracks();
    const lead = createLeadTracks();
    const bass = createBassTracks();
    const levain = createLevainTracks();
    const piano = createPianoTracks();
    const buses = createBusTracks();
    const toaster = createToasterTracks();

    const handles: NebulaDriftTrackHandles = {
        masterTrack,
        droneFolder: drone.folder,
        tSubDrone: drone.subDrone,
        tDarkMist: drone.darkMist,
        tGrainHaze: drone.grainHaze,
        tEtherealVeil: drone.etherealVeil,
        motionFolder: motion.folder,
        tSweepHorizon: motion.sweepHorizon,
        tWarmHalo: motion.warmHalo,
        tRisingMist: motion.risingMist,
        tWildDrift: motion.wildDrift,
        textureFolder: texture.folder,
        tGrainStutter: texture.grainStutter,
        tMetalTick: texture.metalTick,
        tPluckA: texture.pluck,
        tBellDust: texture.bellDust,
        tSeqRipple: texture.ciabattaGrowl,
        leadFolder: lead.folder,
        tLeadMoog: lead.leadSitar,
        tLeadSync: lead.leadSync,
        bassFolder: bass.folder,
        tBassGroove: bass.bassGroove,
        levainFolder: levain.folder,
        tLevHigh: levain.high,
        tLevMid: levain.mid,
        tLevLow: levain.low,
        tLevCall: levain.call,
        tLevAnswer: levain.answer,
        pianoFolder: piano.folder,
        tGrandCrystal: piano.grandCrystal,
        tCrumbsHaze: piano.crumbsHaze,
        tSpaceBus: buses.spaceBus,
        tDelayBus: buses.delayBus,
        toasterFolder: toaster.folder,
        toasterPadTracks: toaster.pads,
        toasterPadNames: toaster.padNames,
    };
    return { ...handles, orderedTracks: buildOrderedTracks(handles) };
}
