import { type DrumEngineType, type ToasterKit } from '../models/ToasterKit';

/**
 * Engine type wire IDs. Must match `Pad::set_param`.
 *
 * IDs 0-12: generic/legacy engines
 * IDs 13-28: circuit-faithful engines (808/909/CR-78)
 * IDs 29-31: named modal voicings
 * IDs 32-33: 808 congas
 * IDs 34-35: brush and cross-stick
 * ID 36: FM kick
 *
 * Kept separate from the preset loader because the loader consumes
 * `projectToasterKitToEngineMessages`, and the projection needs this map —
 * keeping the map there would close an import cycle between them.
 */
export const TOASTER_ENGINE_MAP: Record<DrumEngineType, number> = {
    'kick-808': 13,
    'snare-808': 15,
    'hihat-closed': 16,
    'hihat-open': 16,
    clap: 18,
    cowbell: 23,
    clave: 24,
    rimshot: 25,
    maracas: 26,
    'tom-808-low': 20,
    'tom-808-mid': 21,
    'tom-808-high': 22,
    'conga-808-low': 32,
    'conga-808-high': 33,
    'kick-909': 14,
    'clap-909': 19,
    'hihat-909': 17,
    'cr78-drum': 27,
    'cr78-metallic': 28,
    'kick-analog': 0,
    'snare-analog': 1,
    'hihat-fm-closed': 2,
    'hihat-fm-open': 2,
    tom: 5,
    cymbal: 6,
    shaker: 11,
    'perc-generic': 4,
    brush: 34,
    'cross-stick': 35,
    'modal-tabla': 7,
    'modal-bongo': 7,
    'modal-woodblock': 7,
    'modal-metal': 7,
    'fm-perc': 8,
    'fm-kick': 36,
    sample: 4,
};

const NAMED_TOASTER_ENGINE_MAP: Record<DrumEngineType, number> = {
    ...TOASTER_ENGINE_MAP,
    'modal-bongo': 29,
    'modal-woodblock': 30,
    'modal-metal': 31,
};

export function getToasterEngineId(
    engineType: DrumEngineType,
    modalVoicing: ToasterKit['modalVoicing']
): number | undefined {
    const engineMap = modalVoicing === 'named' ? NAMED_TOASTER_ENGINE_MAP : TOASTER_ENGINE_MAP;

    // Kits from other builds can carry an engine name outside this union.
    return Object.hasOwn(engineMap, engineType) ? engineMap[engineType] : undefined;
}
