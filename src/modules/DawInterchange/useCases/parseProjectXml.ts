import { MAX_TEMPO, MIN_TEMPO } from '#/modules/Transport/stores';
import { secondsBetweenBeats } from '#/modules/Transport/useCases';

import { DAW_PROJECT_XML_TAGS } from './dawProjectXmlTagNames';
import { parseXml } from './parse-xml';
import { projectXmlArrangement } from './projectXmlArrangement';
import { projectXmlTiming } from './projectXmlTiming';
import { projectXmlTracks } from './projectXmlTracks';
import { projectXmlWarnings, type ParseContext } from './projectXmlWarnings';
import { wrap } from './xmlHelpers';

import type {
    DawProjectImportWarning,
    DawProjectMarker,
    DawProjectParsedTrack,
    DawProjectTempoChange,
    DawProjectTimeSignatureChange,
} from './dawProjectTypes';

const { ARRANGEMENT, MUTE, PAN, PROJECT, SOLO, STRUCTURE, TEMPO, TIME_SIGNATURE, TRANSPORT, VOLUME } =
    DAW_PROJECT_XML_TAGS;

export type ParsedProjectXml = {
    tracks: DawProjectParsedTrack[];
    tempoChanges: DawProjectTempoChange[];
    timeSignatureChanges: DawProjectTimeSignatureChange[];
    initialTempo: number;
    initialTimeSignature: { numerator: number; denominator: number };
    markers: DawProjectMarker[];
    warnings: DawProjectImportWarning[];
};

export function parseProjectXml(xml: string): ParsedProjectXml {
    const doc = parseXml(xml);
    const rootElement = doc.documentElement;
    if (!rootElement || rootElement.tagName !== PROJECT) {
        throw new Error(`Expected root <${PROJECT}> element, got <${rootElement?.tagName ?? 'null'}>`);
    }
    const root = wrap(rootElement);

    const transport = projectXmlTiming.parseTransport(root.child(TRANSPORT));
    const context: ParseContext = {
        trackIdMap: new Map(),
        channelToTrackId: new Map(),
        defaultTimeUnit: 'beats',
        tempo: transport.tempo,
        trackNames: new Map(),
        elementOrder: new Map(Array.from(rootElement.getElementsByTagName('*')).map((node, index) => [node, index])),
        warnings: [],
        channels: [],
        rejectedContents: [],
        secondsPositions: [],
    };

    const transportNode = root.child(TRANSPORT);
    projectXmlWarnings.warnParameterMetadata(context, transportNode?.child(TEMPO) ?? null, 'Transport', ['bpm']);
    projectXmlWarnings.warnParameterMetadata(context, transportNode?.child(TIME_SIGNATURE) ?? null, 'Transport', []);
    const tempoNode = transportNode?.child(TEMPO);
    const tempoValue = tempoNode?.attr('value');
    if (
        tempoNode &&
        tempoValue !== null &&
        tempoValue !== undefined &&
        (!tempoValue.trim() ||
            !Number.isFinite(Number(tempoValue)) ||
            Number(tempoValue) < MIN_TEMPO ||
            Number(tempoValue) > MAX_TEMPO)
    ) {
        projectXmlWarnings.warn(context, tempoNode, {
            kind: 'unsupported-element',
            name: tempoNode.attr('name') ?? 'Tempo',
            owner: 'Transport',
            handling: 'partial',
            details: ['tempo'],
        });
    }
    const signatureNode = transportNode?.child(TIME_SIGNATURE);
    if (signatureNode) {
        const numerator = signatureNode.attr('numerator');
        const denominator = signatureNode.attr('denominator');
        const badNumerator =
            numerator !== null &&
            (!numerator.trim() ||
                !Number.isInteger(Number(numerator)) ||
                Number(numerator) < 1 ||
                Number(numerator) > 32);
        const badDenominator =
            denominator !== null && (!denominator.trim() || ![2, 4, 8, 16].includes(Number(denominator)));
        if (badNumerator || badDenominator) {
            projectXmlWarnings.warn(context, signatureNode, {
                kind: 'unsupported-element',
                name: signatureNode.attr('name') ?? 'TimeSignature',
                owner: 'Transport',
                handling: 'partial',
                details: ['time signature'],
            });
        }
    }
    const structureNode = root.child(STRUCTURE);
    const tracks = structureNode ? projectXmlTracks.parseStructure(structureNode, context) : [];

    const masterId = tracks.find((track) => track.kind === 'master')?.id;
    for (const channel of context.channels) {
        const details: string[] = [];
        const role = channel.node.attr('role');
        const roleMatches =
            role === 'regular' ||
            (role === 'master' && channel.kind === 'master') ||
            ((role === 'effect' || role === 'submix') && channel.kind === 'bus');
        if (role && !roleMatches) {
            details.push('channel role');
        }
        const destination = channel.node.attr('destination');
        const destinationId =
            destination === null
                ? undefined
                : (context.channelToTrackId.get(destination) ?? context.trackIdMap.get(destination));
        if (destination !== null && (!masterId || destinationId !== masterId)) {
            details.push('destination');
        }
        if (channel.node.attrBool('solo', false)) {
            details.push('solo');
        }
        const channelName = channel.node.attr('name');
        if (channelName && channelName !== channel.owner) {
            details.push('channel name');
        }
        if (channel.node.attr('color')) {
            details.push('channel color');
        }
        if (channel.node.attr('comment')) {
            details.push('channel comment');
        }
        if (channel.node.attrNumber('audioChannels', 2) !== 2) {
            details.push('channel count');
        }
        if (details.length > 0) {
            projectXmlWarnings.warn(context, channel.node, {
                kind: 'unsupported-element',
                name: channel.node.attr('name') ?? 'Channel',
                owner: channel.owner,
                handling: 'partial',
                details,
            });
        }
        projectXmlWarnings.warnParameterMetadata(context, channel.node.child(MUTE), channel.owner, []);
        projectXmlWarnings.warnParameterMetadata(context, channel.node.child(SOLO), channel.owner, []);
        projectXmlWarnings.warnParameterMetadata(context, channel.node.child(PAN), channel.owner, [
            'linear',
            'normalized',
        ]);
        projectXmlWarnings.warnParameterMetadata(context, channel.node.child(VOLUME), channel.owner, ['linear']);
    }

    const arrangementNode = root.child(ARRANGEMENT);
    let tempoChanges: DawProjectTempoChange[] = [];
    let timeSignatureChanges: DawProjectTimeSignatureChange[] = [];
    let markers: DawProjectMarker[] = [];

    if (arrangementNode) {
        context.defaultTimeUnit = projectXmlTiming.readTimeUnit(arrangementNode, 'beats');
        projectXmlWarnings.warnTimelineMetadata(context, arrangementNode, 'Project');
        const automation = projectXmlTiming.parseMasterTrackAutomation(arrangementNode, context);
        tempoChanges = automation.tempoChanges;
        timeSignatureChanges = automation.timeSignatureChanges;
        projectXmlArrangement.parseArrangementClips({
            arrangement: arrangementNode,
            tracks,
            context,
            tempoChanges,
            tempoPointsUseBeats: automation.tempoPointsUseBeats,
        });
        markers = projectXmlArrangement.parseMarkers(arrangementNode, context.defaultTimeUnit, context.tempo, context);
    }

    const retainedClips = new Set(
        tracks.flatMap((track) =>
            track.clips.flatMap((clip) => (clip.sourceOrder === undefined ? [] : [clip.sourceOrder]))
        )
    );
    for (const rejected of context.rejectedContents) {
        projectXmlWarnings.warnNamedDescendants(context, rejected.node, rejected.owner, { retainedClips });
    }
    const tempoLawChanges = tempoChanges.map((change, index) => ({
        ...change,
        id: `tempo-${String(index)}-${String(change.beat)}`,
    }));
    for (const position of context.secondsPositions) {
        const actual = secondsBetweenBeats(
            tempoLawChanges,
            0,
            position.beat,
            projectXmlTiming.consumerTempo(context.tempo)
        );
        if (Math.abs(actual - position.seconds) > 1e-9) {
            projectXmlWarnings.warn(context, position.node, {
                kind: 'unsupported-element',
                name: position.name,
                owner: position.owner,
                handling: 'partial',
                details: [position.detail],
            });
        }
    }
    const scenes = root.child('Scenes');
    if (scenes) {
        for (const scene of scenes.children('Scene')) {
            const sceneName = scene.attr('name') ?? 'Scene';
            projectXmlWarnings.warn(context, scene, { kind: 'unsupported-element', name: sceneName, owner: 'Scenes' });
            projectXmlWarnings.warnNamedDescendants(context, scene, sceneName);
        }
    }
    context.warnings.sort((a, b) => a.sourceOrder - b.sourceOrder);
    return {
        tracks,
        tempoChanges,
        timeSignatureChanges,
        initialTempo: transport.tempo,
        initialTimeSignature: { numerator: transport.numerator, denominator: transport.denominator },
        markers,
        warnings: context.warnings,
    };
}
