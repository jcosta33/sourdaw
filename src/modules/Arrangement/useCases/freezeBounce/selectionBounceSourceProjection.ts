import { canonicalJson } from '#/utils/canonicalDigest';
import { isRecord } from '#/utils/structuralEquality';

// The storage writer omits undefined optional object properties. A
// staged store model and its prospective CRDT row share that read shape.
function publishedRecord(value: Readonly<Record<string, unknown>>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(value)
            .filter((entry) => entry[1] !== undefined)
            .map(([key, entry]) => [key, publishedValue(entry)])
    );
}
function publishedValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(publishedValue);
    }
    if (isRecord(value)) {
        return publishedRecord(value);
    }
    return value;
}

function collectLinkedLeaderIds(
    byId: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
    starts: readonly Readonly<Record<string, unknown>>[],
    includedIds: Set<string>
): void {
    for (const follower of starts) {
        const visited = new Set<string>();
        if (typeof follower.id === 'string') {
            visited.add(follower.id);
        }
        let leaderId = typeof follower.linkedLaneId === 'string' ? follower.linkedLaneId : undefined;
        while (leaderId !== undefined && !visited.has(leaderId)) {
            const leader = byId.get(leaderId);
            if (!leader) {
                break;
            }
            visited.add(leaderId);
            includedIds.add(leaderId);
            leaderId = typeof leader.linkedLaneId === 'string' ? leader.linkedLaneId : undefined;
        }
    }
}

function selectAutomationLanes(lanes: readonly unknown[], trackIds: ReadonlySet<string>): unknown[] {
    const byId = new Map<string, Readonly<Record<string, unknown>>>();
    const includedIds = new Set<string>();
    const starts: Readonly<Record<string, unknown>>[] = [];

    for (const lane of lanes) {
        if (isRecord(lane) && typeof lane.id === 'string') {
            byId.set(lane.id, lane);
            if (typeof lane.trackId === 'string' && trackIds.has(lane.trackId)) {
                includedIds.add(lane.id);
                starts.push(lane);
            }
        }
    }

    collectLinkedLeaderIds(byId, starts, includedIds);

    return lanes.filter(
        (lane) =>
            !isRecord(lane) ||
            typeof lane.trackId !== 'string' ||
            trackIds.has(lane.trackId) ||
            (typeof lane.id === 'string' && includedIds.has(lane.id))
    );
}

function transportSource(value: unknown): unknown {
    if (!isRecord(value)) {
        return value;
    }
    return {
        tempo: value.tempo,
        timeSignatureNumerator: value.timeSignatureNumerator,
        timeSignatureDenominator: value.timeSignatureDenominator,
        scheduleGrainMs: value.scheduleGrainMs,
    };
}

/** Only source facts consumed by the selected offline subgraph, not navigation or save copies. */
export function selectionBounceSourceProjection(trackIds: ReadonlySet<string>, clipIds: ReadonlySet<string>) {
    function rowsForClips(value: unknown): unknown {
        if (!isRecord(value)) {
            return value;
        }
        return Object.fromEntries(Object.entries(value).filter(([id]) => clipIds.has(id)));
    }
    function trackRows(value: unknown): unknown {
        if (!isRecord(value) || !Array.isArray(value.tracks)) {
            return value;
        }
        return value.tracks.map((track: unknown) => {
            if (!isRecord(track) || typeof track.id !== 'string' || trackIds.has(track.id)) {
                return track;
            }
            // Compensation walks every device and routing endpoint in the
            // session. An unrelated track's name, fader and clips do not enter it.
            return {
                id: track.id,
                parentId: track.parentId,
                devices: track.devices,
                sends: track.sends,
                outputId: track.outputId,
            };
        });
    }
    function automation(value: unknown): unknown {
        if (!isRecord(value) || !Array.isArray(value.lanes)) {
            return value;
        }
        return selectAutomationLanes(value.lanes, trackIds);
    }
    function midiSource(value: unknown): unknown {
        if (!isRecord(value)) {
            return value;
        }
        return {
            probabilitySeed: value.probabilitySeed,
            notesByClipId: rowsForClips(value.notesByClipId),
            ccByClipId: rowsForClips(value.ccByClipId),
            pitchBendByClipId: rowsForClips(value.pitchBendByClipId),
        };
    }
    return (rawDocument: Readonly<Record<string, unknown>>): Record<string, unknown> => {
        const document = rawDocument;
        const midi = document.midi;
        const transport = document.transport;
        const arrangements = document.arrangements;
        return {
            source: canonicalJson(
                publishedRecord({
                    tracks: trackRows(document.tracks),
                    midi: midiSource(midi),
                    transport: transportSource(transport),
                    tempoMap: document.tempoMap,
                    timeSignatureMap: document.timeSignatureMap,
                    automation: automation(document.automation),
                    takeLanes: document.takeLanes,
                    gainEnvelopes: rowsForClips(
                        isRecord(document.gainEnvelopes) ? document.gainEnvelopes.envelopes : document.gainEnvelopes
                    ),
                    sidechainRoutes: document.sidechainRoutes,
                    vcaGroups: document.vcaGroups,
                    adjustmentLayers: document.adjustmentLayers,
                    modulation: document.modulation,
                    grooveTemplates: document.grooveTemplates,
                    chordTrack: document.chordTrack,
                    yeast: document.yeast,
                    projectCreatedAt: isRecord(document.projectMeta)
                        ? document.projectMeta.createdAt
                        : document.projectMeta,
                    activeArrangementId: isRecord(arrangements) ? arrangements.activeArrangementId : arrangements,
                })
            ),
        };
    };
}
