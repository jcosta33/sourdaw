import { type DrumEngineType } from './ToasterKit';

const DRUM_ENGINE_LABELS: Record<DrumEngineType, string> = {
    'kick-808': 'Kick 808',
    'fm-kick': 'FM Kick',
    'snare-808': 'Snare 808',
    'hihat-closed': 'Closed',
    'hihat-open': 'Open',
    clap: 'Clap',
    cowbell: 'Cowbell',
    clave: 'Clave',
    rimshot: 'Rimshot',
    maracas: 'Maracas',
    'tom-808-low': 'Tom 808',
    'tom-808-mid': 'Tom 808',
    'tom-808-high': 'Tom 808',
    'conga-808-low': 'Conga 808',
    'conga-808-high': 'Conga 808',
    'kick-909': 'Kick 909',
    'clap-909': 'Clap 909',
    'hihat-909': 'Hat 909',
    'cr78-drum': 'CR-78',
    'cr78-metallic': 'CR-78 Metal',
    'kick-analog': 'Analog',
    'snare-analog': 'Analog',
    'hihat-fm-closed': 'Closed',
    'hihat-fm-open': 'Open',
    tom: 'Tom',
    cymbal: 'Cymbal',
    shaker: 'Shaker',
    'perc-generic': 'Perc',
    brush: 'Brush',
    'cross-stick': 'Cross Stick',
    'modal-tabla': 'Tabla',
    'modal-bongo': 'Bongo',
    'modal-woodblock': 'Woodblock',
    'modal-metal': 'Metal',
    'fm-perc': 'FM',
    sample: 'Sample',
};

function isDrumEngineType(value: string): value is DrumEngineType {
    return Object.hasOwn(DRUM_ENGINE_LABELS, value);
}

/** The word a pad shows for its engine. A saved kit can carry a type this build does not know. */
export function getDrumEngineLabel(engineType: string): string {
    if (isDrumEngineType(engineType)) {
        return DRUM_ENGINE_LABELS[engineType];
    }
    const words = engineType.replaceAll(/[-_]+/gu, ' ').trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}
