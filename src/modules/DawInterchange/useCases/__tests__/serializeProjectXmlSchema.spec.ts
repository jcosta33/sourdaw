import { describe, expect, it } from 'vitest';

import { parseXml } from '../parse-xml';
import { type ProjectData } from '../projectDataContract';
import { serializeProjectXml } from '../serializeProjectXml';

const VALID_UNITS = new Set([
    'linear',
    'normalized',
    'percent',
    'decibel',
    'hertz',
    'semitones',
    'seconds',
    'beats',
    'bpm',
]);
const VALID_TIME_UNITS = new Set(['beats', 'seconds']);
const VALID_DEVICE_ROLES = new Set(['instrument', 'noteFX', 'audioFX', 'analyzer']);
const VALID_MIXER_ROLES = new Set(['regular', 'master', 'effect', 'submix', 'vca']);
const VALID_CONTENT_TYPES = new Set(['audio', 'automation', 'notes', 'video', 'markers', 'tracks']);
const VALID_INTERPOLATIONS = new Set(['hold', 'linear']);
const XS_NCNAME_PATTERN = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const XS_INT_MIN = -2_147_483_648;
const XS_INT_MAX = 2_147_483_647;

const NAMEABLE_ATTRS = ['name', 'color', 'comment'];
const REFERENCEABLE_ATTRS = [...NAMEABLE_ATTRS, 'id'];
const PARAMETER_ATTRS = [...REFERENCEABLE_ATTRS, 'parameterID'];
const TIMELINE_ATTRS = [...REFERENCEABLE_ATTRS, 'timeUnit', 'track'];
const DEVICE_TAGS = new Set([
    'Device',
    'Vst2Plugin',
    'Vst3Plugin',
    'ClapPlugin',
    'BuiltinDevice',
    'Equalizer',
    'Compressor',
    'NoiseGate',
    'Limiter',
    'AuPlugin',
]);
const TIMELINE_CONTENT_TAGS = new Set([
    'Timeline',
    'Lanes',
    'Notes',
    'Clips',
    'ClipSlot',
    'markers',
    'Warps',
    'Audio',
    'Video',
    'Points',
]);
const POINT_TAGS = new Set(['Point', 'RealPoint', 'EnumPoint', 'BoolPoint', 'IntegerPoint', 'TimeSignaturePoint']);

type ValidationState = {
    errors: string[];
    ids: Set<string>;
    idRefs: Array<{ path: string; value: string }>;
};

function isFiniteNumberString(raw: string | null): boolean {
    return raw !== null && raw.trim() !== '' && Number.isFinite(Number(raw));
}

function isIntegerString(raw: string | null): boolean {
    if (raw === null || !/^-?\d+$/.test(raw)) {
        return false;
    }
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= XS_INT_MIN && parsed <= XS_INT_MAX;
}

function isBooleanString(raw: string | null): boolean {
    return raw === 'true' || raw === 'false';
}

function checkAttributes(
    element: Element,
    allowed: ReadonlySet<string>,
    required: readonly string[],
    path: string,
    state: ValidationState
): void {
    for (const attr of Array.from(element.attributes)) {
        if (!allowed.has(attr.name)) {
            state.errors.push(`${path}: unexpected attribute "${attr.name}"`);
        }
        if (attr.name === 'id') {
            if (!XS_NCNAME_PATTERN.test(attr.value)) {
                state.errors.push(`${path}: id "${attr.value}" is not a valid xs:NCName`);
            } else if (state.ids.has(attr.value)) {
                state.errors.push(`${path}: duplicate id "${attr.value}"`);
            } else {
                state.ids.add(attr.value);
            }
        }
        if (
            attr.name === 'track' ||
            attr.name === 'destination' ||
            attr.name === 'reference' ||
            attr.name === 'parameter'
        ) {
            if (!XS_NCNAME_PATTERN.test(attr.value)) {
                state.errors.push(`${path}@${attr.name}: "${attr.value}" is not a valid xs:NCName IDREF`);
            } else {
                state.idRefs.push({ path: `${path}@${attr.name}`, value: attr.value });
            }
        }
    }
    for (const req of required) {
        if (!element.hasAttribute(req)) {
            state.errors.push(`${path}: missing required attribute "${req}"`);
        }
    }
}

function checkOrderedUniqueChildren(
    element: Element,
    order: readonly string[],
    path: string,
    state: ValidationState,
    repeatable: ReadonlySet<string> = new Set()
): Map<string, Element[]> {
    const grouped = new Map<string, Element[]>();
    let lastIndex = -1;
    for (const child of Array.from(element.children)) {
        const idx = order.indexOf(child.tagName);
        if (idx === -1) {
            state.errors.push(`${path}: unexpected child element <${child.tagName}>`);
            continue;
        }
        if (idx < lastIndex) {
            state.errors.push(`${path}: <${child.tagName}> appears out of Project.xsd sequence`);
        } else if (idx === lastIndex && !repeatable.has(child.tagName)) {
            state.errors.push(`${path}: duplicate <${child.tagName}> element`);
        }
        lastIndex = idx;
        const list = grouped.get(child.tagName) ?? [];
        list.push(child);
        grouped.set(child.tagName, list);
    }
    return grouped;
}

function validateRealParameter(element: Element, path: string, state: ValidationState): void {
    checkAttributes(element, new Set([...PARAMETER_ATTRS, 'min', 'max', 'unit', 'value']), ['unit'], path, state);
    const unit = element.getAttribute('unit');
    if (unit !== null && !VALID_UNITS.has(unit)) {
        state.errors.push(`${path}: invalid unit "${unit}"`);
    }
    if (element.hasAttribute('value') && !isFiniteNumberString(element.getAttribute('value'))) {
        state.errors.push(`${path}: invalid numeric value "${element.getAttribute('value') ?? ''}"`);
    }
    if (element.children.length > 0) {
        state.errors.push(`${path}: expected no child elements`);
    }
}

function validateBoolParameter(element: Element, path: string, state: ValidationState): void {
    checkAttributes(element, new Set([...PARAMETER_ATTRS, 'value']), [], path, state);
    if (element.hasAttribute('value') && !isBooleanString(element.getAttribute('value'))) {
        state.errors.push(`${path}: invalid boolean value "${element.getAttribute('value') ?? ''}"`);
    }
    if (element.children.length > 0) {
        state.errors.push(`${path}: expected no child elements`);
    }
}

function validateTimeSignatureParameter(element: Element, path: string, state: ValidationState): void {
    checkAttributes(
        element,
        new Set([...PARAMETER_ATTRS, 'numerator', 'denominator']),
        ['numerator', 'denominator'],
        path,
        state
    );
    if (!isIntegerString(element.getAttribute('numerator'))) {
        state.errors.push(`${path}: numerator must be an integer`);
    }
    if (!isIntegerString(element.getAttribute('denominator'))) {
        state.errors.push(`${path}: denominator must be an integer`);
    }
    if (element.children.length > 0) {
        state.errors.push(`${path}: expected no child elements`);
    }
}

function validateDevice(element: Element, path: string, state: ValidationState): void {
    checkAttributes(
        element,
        new Set([...REFERENCEABLE_ATTRS, 'deviceID', 'deviceName', 'deviceRole', 'deviceVendor', 'loaded']),
        ['deviceName', 'deviceRole'],
        path,
        state
    );
    const role = element.getAttribute('deviceRole');
    if (role !== null && !VALID_DEVICE_ROLES.has(role)) {
        state.errors.push(`${path}: invalid deviceRole "${role}"`);
    }
    if (element.hasAttribute('loaded') && !isBooleanString(element.getAttribute('loaded'))) {
        state.errors.push(`${path}: invalid loaded boolean`);
    }
    const children = checkOrderedUniqueChildren(element, ['Parameters', 'Enabled', 'State'], path, state);
    for (const enabled of children.get('Enabled') ?? []) {
        validateBoolParameter(enabled, `${path}/Enabled`, state);
    }
    for (const stateRef of children.get('State') ?? []) {
        checkAttributes(stateRef, new Set(['path', 'external']), ['path'], `${path}/State`, state);
    }
}

function validateChannel(element: Element, path: string, state: ValidationState): void {
    checkAttributes(
        element,
        new Set([...REFERENCEABLE_ATTRS, 'audioChannels', 'destination', 'role', 'solo']),
        [],
        path,
        state
    );
    const role = element.getAttribute('role');
    if (role !== null && !VALID_MIXER_ROLES.has(role)) {
        state.errors.push(`${path}: invalid mixer role "${role}"`);
    }
    if (element.hasAttribute('solo') && !isBooleanString(element.getAttribute('solo'))) {
        state.errors.push(`${path}: invalid solo boolean`);
    }
    if (element.hasAttribute('audioChannels') && !isIntegerString(element.getAttribute('audioChannels'))) {
        state.errors.push(`${path}: audioChannels must be an integer`);
    }
    const children = checkOrderedUniqueChildren(element, ['Devices', 'Mute', 'Pan', 'Sends', 'Volume'], path, state);
    for (const devices of children.get('Devices') ?? []) {
        checkAttributes(devices, new Set(), [], `${path}/Devices`, state);
        let index = 0;
        for (const dev of Array.from(devices.children)) {
            if (!DEVICE_TAGS.has(dev.tagName)) {
                state.errors.push(`${path}/Devices[${String(index)}]: unexpected element <${dev.tagName}>`);
            } else {
                validateDevice(dev, `${path}/Devices/${dev.tagName}[${String(index)}]`, state);
            }
            index += 1;
        }
    }
    for (const mute of children.get('Mute') ?? []) {
        validateBoolParameter(mute, `${path}/Mute`, state);
    }
    for (const pan of children.get('Pan') ?? []) {
        validateRealParameter(pan, `${path}/Pan`, state);
    }
    for (const volume of children.get('Volume') ?? []) {
        validateRealParameter(volume, `${path}/Volume`, state);
    }
}

function validateTrack(element: Element, path: string, state: ValidationState): void {
    checkAttributes(element, new Set([...REFERENCEABLE_ATTRS, 'contentType', 'loaded']), [], path, state);
    const contentType = element.getAttribute('contentType');
    if (contentType !== null) {
        const tokens = contentType.trim().split(/\s+/).filter(Boolean);
        for (const token of tokens) {
            if (!VALID_CONTENT_TYPES.has(token)) {
                state.errors.push(`${path}: invalid contentType token "${token}"`);
            }
        }
    }
    if (element.hasAttribute('loaded') && !isBooleanString(element.getAttribute('loaded'))) {
        state.errors.push(`${path}: invalid loaded boolean`);
    }
    const children = checkOrderedUniqueChildren(element, ['Channel', 'Track'], path, state, new Set(['Track']));
    for (const channel of children.get('Channel') ?? []) {
        validateChannel(channel, `${path}/Channel`, state);
    }
    let trackIndex = 0;
    for (const childTrack of children.get('Track') ?? []) {
        validateTrack(childTrack, `${path}/Track[${String(trackIndex)}]`, state);
        trackIndex += 1;
    }
}

function validateTimelineAttributes(
    element: Element,
    path: string,
    state: ValidationState,
    extra: string[] = []
): void {
    checkAttributes(element, new Set([...TIMELINE_ATTRS, ...extra]), [], path, state);
    const timeUnit = element.getAttribute('timeUnit');
    if (timeUnit !== null && !VALID_TIME_UNITS.has(timeUnit)) {
        state.errors.push(`${path}: invalid timeUnit "${timeUnit}"`);
    }
}

function validateAudio(element: Element, path: string, state: ValidationState): void {
    checkAttributes(
        element,
        new Set([...TIMELINE_ATTRS, 'duration', 'algorithm', 'channels', 'sampleRate']),
        ['duration', 'channels', 'sampleRate'],
        path,
        state
    );
    const timeUnit = element.getAttribute('timeUnit');
    if (timeUnit !== null && !VALID_TIME_UNITS.has(timeUnit)) {
        state.errors.push(`${path}: invalid timeUnit "${timeUnit}"`);
    }
    const channels = element.getAttribute('channels');
    if (!isIntegerString(channels) || Number(channels) < 1) {
        state.errors.push(`${path}: channels must be a positive integer`);
    }
    const sampleRate = element.getAttribute('sampleRate');
    if (!isIntegerString(sampleRate) || Number(sampleRate) < 1) {
        state.errors.push(`${path}: sampleRate must be a positive integer`);
    }
    const duration = element.getAttribute('duration');
    if (!isFiniteNumberString(duration) || Number(duration) < 0) {
        state.errors.push(`${path}: duration must be a non-negative number`);
    }
    const children = Array.from(element.children);
    if (children.length !== 1 || children[0]?.tagName !== 'File') {
        state.errors.push(`${path}: must contain exactly one <File> child`);
        return;
    }
    const file = children[0];
    checkAttributes(file, new Set(['path', 'external']), ['path'], `${path}/File`, state);
    if (file.hasAttribute('external') && !isBooleanString(file.getAttribute('external'))) {
        state.errors.push(`${path}/File: invalid external boolean`);
    }
    if (file.children.length > 0) {
        state.errors.push(`${path}/File: expected no children`);
    }
}

function validateNote(element: Element, path: string, state: ValidationState): void {
    checkAttributes(
        element,
        new Set(['time', 'duration', 'channel', 'key', 'vel', 'rel']),
        ['time', 'duration', 'channel', 'key'],
        path,
        state
    );
    if (!isIntegerString(element.getAttribute('channel'))) {
        state.errors.push(`${path}: channel must be an integer`);
    }
    if (!isIntegerString(element.getAttribute('key'))) {
        state.errors.push(`${path}: key must be an integer`);
    }
    if (element.children.length > 1) {
        state.errors.push(`${path}: expected at most one child`);
    }
}

function validateNotes(element: Element, path: string, state: ValidationState): void {
    validateTimelineAttributes(element, path, state);
    let index = 0;
    for (const child of Array.from(element.children)) {
        if (child.tagName !== 'Note') {
            state.errors.push(`${path}: unexpected child <${child.tagName}>`);
        } else {
            validateNote(child, `${path}/Note[${String(index)}]`, state);
        }
        index += 1;
    }
}

function validateClip(element: Element, path: string, state: ValidationState): void {
    checkAttributes(
        element,
        new Set([
            ...NAMEABLE_ATTRS,
            'time',
            'duration',
            'contentTimeUnit',
            'playStart',
            'playStop',
            'loopStart',
            'loopEnd',
            'fadeTimeUnit',
            'fadeInTime',
            'fadeOutTime',
            'enable',
            'reference',
        ]),
        ['time'],
        path,
        state
    );
    if (!isFiniteNumberString(element.getAttribute('time'))) {
        state.errors.push(`${path}: time must be numeric`);
    }
    if (element.children.length > 1) {
        state.errors.push(`${path}: expected at most one timeline child`);
    }
    const child = element.children[0];
    if (!child) {
        return;
    }
    if (!TIMELINE_CONTENT_TAGS.has(child.tagName)) {
        state.errors.push(`${path}: unexpected child <${child.tagName}>`);
        return;
    }
    if (child.tagName === 'Audio') {
        validateAudio(child, `${path}/Audio`, state);
    } else if (child.tagName === 'Notes') {
        validateNotes(child, `${path}/Notes`, state);
    }
}

function validatePoints(element: Element, path: string, state: ValidationState): void {
    validateTimelineAttributes(element, path, state, ['unit']);
    if (element.hasAttribute('unit')) {
        const unit = element.getAttribute('unit');
        if (unit !== null && !VALID_UNITS.has(unit)) {
            state.errors.push(`${path}: invalid unit "${unit}"`);
        }
    }
    const children = Array.from(element.children);
    const target = children[0];
    if (!target || target.tagName !== 'Target') {
        state.errors.push(`${path}: first child must be <Target>`);
        return;
    }
    checkAttributes(
        target,
        new Set(['parameter', 'expression', 'channel', 'key', 'controller']),
        [],
        `${path}/Target`,
        state
    );
    if (target.children.length > 0) {
        state.errors.push(`${path}/Target: expected no children`);
    }
    for (let i = 1; i < children.length; i++) {
        const pt = children[i]!;
        if (!POINT_TAGS.has(pt.tagName)) {
            state.errors.push(`${path}: unexpected point child <${pt.tagName}>`);
            continue;
        }
        if (pt.tagName === 'RealPoint') {
            checkAttributes(
                pt,
                new Set(['time', 'value', 'interpolation']),
                ['time', 'value'],
                `${path}/RealPoint[${String(i)}]`,
                state
            );
            const interp = pt.getAttribute('interpolation');
            if (interp !== null && !VALID_INTERPOLATIONS.has(interp)) {
                state.errors.push(`${path}/RealPoint[${String(i)}]: invalid interpolation "${interp}"`);
            }
        } else if (pt.tagName === 'TimeSignaturePoint') {
            checkAttributes(
                pt,
                new Set(['time', 'numerator', 'denominator']),
                ['time', 'numerator', 'denominator'],
                `${path}/TimeSignaturePoint[${String(i)}]`,
                state
            );
            if (!isIntegerString(pt.getAttribute('numerator')) || !isIntegerString(pt.getAttribute('denominator'))) {
                state.errors.push(`${path}/TimeSignaturePoint[${String(i)}]: numerator/denominator must be integers`);
            }
        }
    }
}

function validateLanes(element: Element, path: string, state: ValidationState): void {
    validateTimelineAttributes(element, path, state);
    let index = 0;
    for (const child of Array.from(element.children)) {
        if (!TIMELINE_CONTENT_TAGS.has(child.tagName)) {
            state.errors.push(`${path}: unexpected child <${child.tagName}>`);
        } else if (child.tagName === 'Clips') {
            validateTimelineAttributes(child, `${path}/Clips[${String(index)}]`, state);
            let clipIdx = 0;
            for (const clip of Array.from(child.children)) {
                if (clip.tagName !== 'Clip') {
                    state.errors.push(`${path}/Clips[${String(index)}]: unexpected child <${clip.tagName}>`);
                } else {
                    validateClip(clip, `${path}/Clips[${String(index)}]/Clip[${String(clipIdx)}]`, state);
                }
                clipIdx += 1;
            }
        } else if (child.tagName === 'Points') {
            validatePoints(child, `${path}/Points[${String(index)}]`, state);
        } else if (child.tagName === 'Lanes') {
            validateLanes(child, `${path}/Lanes[${String(index)}]`, state);
        }
        index += 1;
    }
}

function validateMarkers(element: Element, path: string, state: ValidationState): void {
    validateTimelineAttributes(element, path, state);
    const children = Array.from(element.children);
    if (children.length === 0) {
        state.errors.push(`${path}: <Markers> must contain at least one <Marker>`);
    }
    let index = 0;
    for (const child of children) {
        if (child.tagName !== 'Marker') {
            state.errors.push(`${path}: unexpected child <${child.tagName}>`);
        } else {
            checkAttributes(
                child,
                new Set([...NAMEABLE_ATTRS, 'time']),
                ['time'],
                `${path}/Marker[${String(index)}]`,
                state
            );
            if (!isFiniteNumberString(child.getAttribute('time'))) {
                state.errors.push(`${path}/Marker[${String(index)}]: time must be numeric`);
            }
            if (child.children.length > 0) {
                state.errors.push(`${path}/Marker[${String(index)}]: expected no children`);
            }
        }
        index += 1;
    }
}

function validateProjectXmlAgainstXsd(xml: string): string[] {
    const doc = parseXml(xml);
    const root = doc.documentElement;
    const state: ValidationState = { errors: [], ids: new Set(), idRefs: [] };

    if (root.tagName !== 'Project') {
        return [`Expected root <Project>, got <${root.tagName}>`];
    }
    checkAttributes(root, new Set(['version']), ['version'], 'Project', state);
    const rootChildren = checkOrderedUniqueChildren(
        root,
        ['Application', 'Transport', 'Structure', 'Arrangement', 'Scenes'],
        'Project',
        state
    );
    const apps = rootChildren.get('Application') ?? [];
    if (apps.length !== 1) {
        state.errors.push('Project: <Application> is required');
    } else {
        checkAttributes(apps[0]!, new Set(['name', 'version']), ['name', 'version'], 'Project/Application', state);
        if (apps[0]!.children.length > 0) {
            state.errors.push('Project/Application: expected no children');
        }
    }

    for (const transport of rootChildren.get('Transport') ?? []) {
        checkAttributes(transport, new Set(), [], 'Project/Transport', state);
        const tChildren = checkOrderedUniqueChildren(
            transport,
            ['Tempo', 'TimeSignature'],
            'Project/Transport',
            state
        );
        for (const tempo of tChildren.get('Tempo') ?? []) {
            validateRealParameter(tempo, 'Project/Transport/Tempo', state);
        }
        for (const ts of tChildren.get('TimeSignature') ?? []) {
            validateTimeSignatureParameter(ts, 'Project/Transport/TimeSignature', state);
        }
    }

    for (const structure of rootChildren.get('Structure') ?? []) {
        checkAttributes(structure, new Set(), [], 'Project/Structure', state);
        let index = 0;
        for (const child of Array.from(structure.children)) {
            if (child.tagName === 'Track') {
                validateTrack(child, `Project/Structure/Track[${String(index)}]`, state);
            } else if (child.tagName === 'Channel') {
                validateChannel(child, `Project/Structure/Channel[${String(index)}]`, state);
            } else {
                state.errors.push(`Project/Structure: unexpected child <${child.tagName}>`);
            }
            index += 1;
        }
    }

    for (const arrangement of rootChildren.get('Arrangement') ?? []) {
        checkAttributes(arrangement, new Set(REFERENCEABLE_ATTRS), [], 'Project/Arrangement', state);
        const arrChildren = checkOrderedUniqueChildren(
            arrangement,
            ['Lanes', 'Markers', 'TempoAutomation', 'TimeSignatureAutomation'],
            'Project/Arrangement',
            state
        );
        for (const lanes of arrChildren.get('Lanes') ?? []) {
            validateLanes(lanes, 'Project/Arrangement/Lanes', state);
        }
        for (const markers of arrChildren.get('Markers') ?? []) {
            validateMarkers(markers, 'Project/Arrangement/Markers', state);
        }
        for (const tempoAuto of arrChildren.get('TempoAutomation') ?? []) {
            validatePoints(tempoAuto, 'Project/Arrangement/TempoAutomation', state);
        }
        for (const tsAuto of arrChildren.get('TimeSignatureAutomation') ?? []) {
            validatePoints(tsAuto, 'Project/Arrangement/TimeSignatureAutomation', state);
        }
    }

    for (const ref of state.idRefs) {
        if (!state.ids.has(ref.value)) {
            state.errors.push(`${ref.path}: unresolved IDREF "${ref.value}"`);
        }
    }

    return state.errors;
}

function buildRichProjectFixture(): ProjectData {
    return {
        version: 1,
        meta: {
            name: 'Schema Conformance Song',
            createdAt: 0,
            updatedAt: 0,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'Equal Temperament', frequencies: [] },
        },
        transport: {
            tempo: 124,
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 0,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 1,
        },
        arrangement: {
            tracks: [
                {
                    id: 'master-1',
                    name: 'Master',
                    kind: 'master',
                    muted: false,
                    soloed: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    color: '#64748b',
                    clips: [],
                    devices: [
                        { id: 'dev-eq', type: 'builtin-eq', name: 'Master EQ', bypassed: false, parameterValues: {} },
                    ],
                    sends: [],
                    midiFx: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto',
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'hw_out',
                    automationMode: 'read',
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'master-alt',
                    alternatives: [{ id: 'master-alt', name: 'Alt 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
                {
                    id: 'bus-1',
                    name: 'Drum Bus',
                    kind: 'bus',
                    muted: false,
                    soloed: true,
                    armed: false,
                    gain: 0.9,
                    pan: -0.25,
                    color: '#22c55e',
                    clips: [],
                    devices: [],
                    sends: [],
                    midiFx: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto',
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'master-1',
                    automationMode: 'read',
                    groupId: null,
                    soloSafe: true,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'bus-alt',
                    alternatives: [{ id: 'bus-alt', name: 'Alt 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
                {
                    id: 'folder-1',
                    name: 'Rhythm',
                    kind: 'folder',
                    muted: false,
                    soloed: false,
                    armed: false,
                    gain: 1,
                    pan: 0,
                    color: '#eab308',
                    clips: [],
                    devices: [],
                    sends: [],
                    midiFx: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto',
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'master-1',
                    automationMode: 'read',
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'folder-alt',
                    alternatives: [{ id: 'folder-alt', name: 'Alt 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
                {
                    id: 'audio-1',
                    name: 'Kick',
                    kind: 'audio',
                    muted: true,
                    soloed: false,
                    armed: false,
                    gain: 1.2,
                    pan: 0.5,
                    color: '#ef4444',
                    clips: [
                        {
                            id: 'clip-audio-1',
                            trackId: 'audio-1',
                            name: 'Kick Hit',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '',
                            locked: false,
                            muted: false,
                            bufferId: 'buf-kick',
                        },
                        {
                            id: 'clip-audio-fallback',
                            trackId: 'audio-1',
                            name: 'Kick Fallback Meta',
                            startBeat: 4,
                            endBeat: 8,
                            type: 'audio',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '',
                            locked: false,
                            muted: false,
                            bufferId: 'buf-no-meta',
                        },
                    ],
                    devices: [
                        {
                            id: 'dev-comp',
                            type: 'builtin-compressor',
                            name: 'Glue',
                            bypassed: true,
                            parameterValues: {},
                        },
                        { id: 'dev-meter', type: 'analyzer', name: 'Scope', bypassed: false, parameterValues: {} },
                    ],
                    sends: [],
                    midiFx: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                    parentId: 'folder-1',
                    collapsed: false,
                    inputMonitoring: 'auto',
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'bus-1',
                    automationMode: 'read',
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'audio-alt',
                    alternatives: [{ id: 'audio-alt', name: 'Alt 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
                {
                    id: 'midi-1',
                    name: 'Synth',
                    kind: 'midi',
                    muted: false,
                    soloed: true,
                    armed: false,
                    gain: 0.8,
                    pan: 0,
                    color: '#3b82f6',
                    clips: [
                        {
                            id: 'clip-midi-1',
                            trackId: 'midi-1',
                            name: 'Lead',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'midi',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '',
                            locked: false,
                            muted: false,
                        },
                    ],
                    devices: [
                        {
                            id: 'dev-synth',
                            type: 'builtin-synth',
                            name: 'Lead Synth',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                    sends: [],
                    midiFx: [],
                    frozen: false,
                    freezeState: { status: 'unfrozen' },
                    parentId: null,
                    collapsed: false,
                    inputMonitoring: 'auto',
                    hidden: false,
                    disabled: false,
                    height: 80,
                    outputId: 'master-1',
                    automationMode: 'read',
                    groupId: null,
                    soloSafe: false,
                    notes: '',
                    inputId: null,
                    activeAlternativeId: 'midi-alt',
                    alternatives: [{ id: 'midi-alt', name: 'Alt 1', clips: [] }],
                    vcaGroupId: null,
                    midiOutputTrackId: null,
                    followChordTrack: false,
                },
            ],
        },
        automation: { lanes: [] },
        midi: {
            notesByClipId: {
                'clip-midi-1': [
                    {
                        id: 'n1',
                        pitch: 64,
                        startBeat: 0,
                        duration: 2,
                        velocity: 100,
                        probability: 100,
                        pressure: 0,
                        slide: 0,
                        pitchBend: 0,
                    },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        },
        mixer: { master: { gain: 1, pan: 0 }, buses: [] },
        markers: [{ id: 'm1', beat: 4, name: 'Drop', color: '#f59e0b' }],
        tempoMap: {
            changes: [
                { beat: 0, tempo: 124, curve: 'linear' },
                { beat: 8, tempo: 136, curve: 'instant' },
            ],
        },
        timeSignatureMap: {
            changes: [
                { beat: 0, numerator: 6, denominator: 8 },
                { beat: 12, numerator: 4, denominator: 4 },
            ],
        },
        history: { checkpoints: [] },
    };
}

describe('serializeProjectXml — Bitwig Project.xsd schema conformance', () => {
    it('produces zero schema violations for tracks, channels, devices, audio, notes, markers, and automations', () => {
        const xml = serializeProjectXml({
            project: buildRichProjectFixture(),
            audioPathByBufferId: new Map([
                ['buf-kick', 'audio/kick.wav'],
                ['buf-no-meta', 'audio/nometa.wav'],
            ]),
            audioMetadataByBufferId: new Map([['buf-kick', { channels: 2, sampleRate: 48_000, duration: 1.935484 }]]),
        });

        expect(validateProjectXmlAgainstXsd(xml)).toEqual([]);
        expect(xml).not.toContain('contentType="mix"');
        expect(xml).not.toContain('type="masterChannel"');
        expect(xml).not.toContain('type="bus"');
        expect(xml).not.toContain('<Solo');
        expect(xml).not.toContain('bypassed=');
        expect(xml).not.toContain('<Arrangement timeUnit=');
        expect(xml).not.toContain('<Points target="tempo"');
        expect(xml).not.toContain('<Points target="timeSignature"');
    });

    it('produces zero schema violations when markers and tempo/time-sig maps are empty', () => {
        const project = buildRichProjectFixture();
        project.markers = [];
        project.tempoMap = undefined;
        project.timeSignatureMap = undefined;
        const xml = serializeProjectXml({
            project,
            audioPathByBufferId: new Map([['buf-kick', 'audio/kick.wav']]),
        });

        expect(validateProjectXmlAgainstXsd(xml)).toEqual([]);
    });

    it('allocates unique xs:NCName IDs for colliding or digit-prefixed track IDs', () => {
        const base = buildRichProjectFixture();
        const templateTrack = base.arrangement.tracks[3]!;
        const midiTrack = base.arrangement.tracks[4]!;
        base.arrangement.tracks = [
            {
                ...templateTrack,
                id: 't1',
                name: 'T1',
                parentId: null,
                clips: [{ ...templateTrack.clips[0]!, id: 'c-t1', trackId: 't1' }],
            },
            {
                ...templateTrack,
                id: 't1-channel',
                name: 'T1 Channel Track',
                parentId: null,
                clips: [{ ...templateTrack.clips[0]!, id: 'c-t1-ch', trackId: 't1-channel' }],
            },
            {
                ...midiTrack,
                id: '123-track',
                name: 'Digit Prefixed',
                parentId: null,
                clips: [{ ...midiTrack.clips[0]!, id: 'c-123', trackId: '123-track' }],
            },
        ];

        const xml = serializeProjectXml({
            project: base,
            audioPathByBufferId: new Map([['buf-kick', 'audio/kick.wav']]),
            audioMetadataByBufferId: new Map([['buf-kick', { channels: 2, sampleRate: 48_000, duration: 2 }]]),
        });

        expect(validateProjectXmlAgainstXsd(xml)).toEqual([]);
        expect(xml).toContain('<Track id="t1"');
        expect(xml).toContain('<Channel id="t1-channel_2"');
        expect(xml).toContain('<Track id="t1-channel"');
        expect(xml).toContain('<Track id="id_123-track"');
        expect(xml).toContain('<Clips track="id_123-track"');
    });

    it('formats xs:int pitches and time signatures and handles empty tracks, empty notes, and playStart', () => {
        const emptyTracksProject = buildRichProjectFixture();
        emptyTracksProject.arrangement.tracks = [];
        emptyTracksProject.markers = [];
        const emptyXml = serializeProjectXml({ project: emptyTracksProject, audioPathByBufferId: new Map() });
        expect(validateProjectXmlAgainstXsd(emptyXml)).toEqual([]);

        const project = buildRichProjectFixture();
        const audioTrack = project.arrangement.tracks[3]!;
        const midiTrack = project.arrangement.tracks[4]!;
        audioTrack.parentId = null;
        audioTrack.clips = [{ ...audioTrack.clips[0]!, sampleStartBeat: 2 }];
        midiTrack.clips = [
            { ...midiTrack.clips[0]!, id: 'clip-empty-notes', midiOffsetBeats: -1 },
            { ...midiTrack.clips[0]!, id: 'clip-fractional-note' },
        ];
        project.midi.notesByClipId = {
            'clip-empty-notes': [],
            'clip-fractional-note': [
                {
                    id: 'n-frac',
                    pitch: 60.6,
                    startBeat: 0,
                    duration: 1,
                    velocity: 100,
                    probability: 100,
                    pressure: 0,
                    slide: 0,
                    pitchBend: 0,
                },
            ],
        };
        project.transport.timeSignatureNumerator = 3.4;
        project.transport.timeSignatureDenominator = 4.2;
        project.timeSignatureMap = {
            changes: [{ beat: 0, numerator: 6.7, denominator: 8.1 }],
        };
        project.arrangement.tracks = [audioTrack, midiTrack];

        const xml = serializeProjectXml({
            project,
            audioPathByBufferId: new Map([['buf-kick', 'audio/kick.wav']]),
            audioMetadataByBufferId: new Map([['buf-kick', { channels: 2, sampleRate: 48_000, duration: 2 }]]),
        });

        expect(validateProjectXmlAgainstXsd(xml)).toEqual([]);
        expect(xml).toContain('playStart="2"');
        expect(xml).toContain('playStart="-1"');
        expect(xml).toContain('key="61"');
        expect(xml).toContain('<TimeSignature numerator="3" denominator="4"/>');
        expect(xml).toContain('<TimeSignaturePoint time="0" numerator="7" denominator="8"/>');
    });

    const negativeMutations: Array<{ label: string; mutate: (xml: string) => string }> = [
        {
            label: 'Solo child element',
            mutate: (xml) =>
                xml.replace(
                    '<Volume value="1" unit="linear"/>',
                    '<Volume value="1" unit="linear"/><Solo value="false"/>'
                ),
        },
        {
            label: 'Channel child order',
            mutate: (xml) =>
                xml.replace(
                    '<Mute value="false"/>\n' +
                        '                <Pan value="0.5" unit="normalized"/>\n' +
                        '                <Volume value="1" unit="linear"/>',
                    '<Volume value="1" unit="linear"/>\n' +
                        '                <Pan value="0.5" unit="normalized"/>\n' +
                        '                <Mute value="false"/>'
                ),
        },
        {
            label: 'missing unit on Tempo',
            mutate: (xml) => xml.replace('<Tempo value="124" unit="bpm"/>', '<Tempo value="124"/>'),
        },
        {
            label: 'invalid deviceRole',
            mutate: (xml) => xml.replace('deviceRole="instrument"', 'deviceRole="builtin-synth"'),
        },
        {
            label: 'missing Audio attributes',
            mutate: (xml) => xml.replace(/<Audio [^>]+>/, '<Audio>'),
        },
        {
            label: 'missing Note channel',
            mutate: (xml) => xml.replace(' channel="0"', ''),
        },
        {
            label: 'Arrangement timeUnit',
            mutate: (xml) => xml.replace('<Arrangement>', '<Arrangement timeUnit="beats">'),
        },
        {
            label: 'Track contentType mix',
            mutate: (xml) =>
                xml.replace(
                    'id="master-1" name="Master" contentType="audio"',
                    'id="master-1" name="Master" contentType="mix"'
                ),
        },
        {
            label: 'missing Target in TempoAutomation',
            mutate: (xml) => xml.replace(/<TempoAutomation([^>]*)>\s*<Target\/>/, '<TempoAutomation$1>'),
        },
        {
            label: 'legacy Points target=tempo inside Lanes',
            mutate: (xml) =>
                xml.replace(
                    '</Lanes>',
                    '    <Points target="tempo" timeUnit="beats"><RealPoint time="0" value="124"/></Points>\n' +
                        '        </Lanes>'
                ),
        },
        {
            label: 'digit-prefixed Track id (invalid xs:NCName)',
            mutate: (xml) => xml.replace('id="master-1"', 'id="123-master"'),
        },
        {
            label: 'empty Clips track IDREF',
            mutate: (xml) => xml.replace('<Clips track="audio-1"', '<Clips track=""'),
        },
    ];

    it.each(negativeMutations)('rejects non-conformant XML in negative self-check: $label', ({ mutate }) => {
        const validXml = serializeProjectXml({
            project: buildRichProjectFixture(),
            audioPathByBufferId: new Map([['buf-kick', 'audio/kick.wav']]),
            audioMetadataByBufferId: new Map([['buf-kick', { channels: 2, sampleRate: 48_000, duration: 1.5 }]]),
        });
        const brokenXml = mutate(validXml);
        expect(brokenXml).not.toBe(validXml);
        expect(validateProjectXmlAgainstXsd(brokenXml).length).toBeGreaterThan(0);
    });
});
