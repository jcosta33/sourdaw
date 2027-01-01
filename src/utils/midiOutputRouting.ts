export type MidiOutputRoutingTrack = {
    readonly id: string;
    readonly kind: string;
    readonly disabled?: boolean;
    readonly midiOutputTrackId?: string | null;
};

export type MidiOutputRouteValidation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type MidiOutputWithholdingTrack = MidiOutputRoutingTrack & {
    readonly muted?: boolean;
    readonly sends?: readonly { readonly busId: string; readonly preFader: boolean }[];
};

/** Whether `track` is a MIDI track eligible to receive routed MIDI events. */
export function canTrackReceiveMidi(track: { readonly kind: string }): boolean {
    return track.kind === 'midi';
}

/** Whether a track's own MIDI is withheld, allowing a muted cue send only to a live bus. */
export function shouldWithholdTrackMidi(track: MidiOutputWithholdingTrack, busTrackIds: ReadonlySet<string>): boolean {
    if (track.disabled) {
        return true;
    }
    return track.muted === true && !(track.sends ?? []).some((send) => send.preFader && busTrackIds.has(send.busId));
}

/** Whether routing `sourceTrackId` to `destinationTrackId` would introduce a routing cycle. */
export function wouldCreateMidiOutputCycle({
    sourceTrackId,
    destinationTrackId,
    tracks,
}: {
    sourceTrackId: string;
    destinationTrackId: string;
    tracks: readonly MidiOutputRoutingTrack[];
}): boolean {
    if (sourceTrackId === destinationTrackId) {
        return true;
    }
    const visited = new Set<string>();
    let currentId: string | null | undefined = destinationTrackId;
    while (currentId) {
        if (currentId === sourceTrackId) {
            return true;
        }
        if (visited.has(currentId)) {
            return false;
        }
        visited.add(currentId);
        currentId = tracks.find((track) => track.id === currentId)?.midiOutputTrackId;
    }
    return false;
}

/** Validate setting `sourceTrackId`'s MIDI output destination to `destinationTrackId`. */
export function validateMidiOutputRoute({
    sourceTrackId,
    destinationTrackId,
    tracks,
}: {
    sourceTrackId: string;
    destinationTrackId: string;
    tracks: readonly MidiOutputRoutingTrack[];
}): MidiOutputRouteValidation {
    const sourceTrack = tracks.find((track) => track.id === sourceTrackId);
    if (!sourceTrack) {
        return { ok: false, reason: `Track "${sourceTrackId}" was not found` };
    }
    if (sourceTrack.kind !== 'midi') {
        return { ok: false, reason: `Track "${sourceTrackId}" cannot send MIDI` };
    }
    if (sourceTrackId === destinationTrackId) {
        return { ok: false, reason: 'A track cannot route MIDI output to itself' };
    }
    const destinationTrack = tracks.find((track) => track.id === destinationTrackId);
    if (!destinationTrack) {
        return { ok: false, reason: `Destination track "${destinationTrackId}" was not found` };
    }
    if (!canTrackReceiveMidi(destinationTrack)) {
        return { ok: false, reason: `Destination track "${destinationTrackId}" cannot receive MIDI` };
    }
    if (wouldCreateMidiOutputCycle({ sourceTrackId, destinationTrackId, tracks })) {
        return {
            ok: false,
            reason: `Routing MIDI from "${sourceTrackId}" to "${destinationTrackId}" would create a routing cycle`,
        };
    }
    return { ok: true };
}

/**
 * A persisted route is structurally usable when every hop after its source is
 * an existing MIDI track and the chain ends instead of entering a cycle.
 * Disabled and frozen destinations stay routed: those are reversible runtime
 * states, not stale project structure.
 */
function isStructurallyValidMidiOutputRoute<TTrack extends MidiOutputRoutingTrack>(
    tracksById: ReadonlyMap<string, TTrack>,
    sourceTrack: TTrack
): boolean {
    if (!sourceTrack.midiOutputTrackId) {
        return true;
    }
    if (!canTrackReceiveMidi(sourceTrack)) {
        return false;
    }
    const visited = new Set([sourceTrack.id]);
    let currentId: string | null | undefined = sourceTrack.midiOutputTrackId;
    while (currentId) {
        if (visited.has(currentId)) {
            return false;
        }
        visited.add(currentId);
        const destination = tracksById.get(currentId);
        if (!destination || !canTrackReceiveMidi(destination)) {
            return false;
        }
        currentId = destination.midiOutputTrackId;
    }
    return true;
}

function collectInvalidMidiOutputRouteIds(tracks: readonly MidiOutputRoutingTrack[]): Set<string> {
    const tracksById = new Map(tracks.map((track) => [track.id, track]));
    const invalidIds = new Set<string>();
    for (const track of tracks) {
        if (!isStructurallyValidMidiOutputRoute(tracksById, track)) {
            invalidIds.add(track.id);
        }
    }
    return invalidIds;
}

/** Whether every stored route follows only existing MIDI tracks and ends without a cycle. */
export function areMidiOutputRoutesStructurallyValid(tracks: readonly MidiOutputRoutingTrack[]): boolean {
    return collectInvalidMidiOutputRouteIds(tracks).size === 0;
}

/**
 * Migrates routes persisted before route validation: a destination deleted by
 * the old removal path, a non-MIDI destination, or a cycle the old selector
 * allowed all become unrouted. Clearing the source restores its own instrument
 * as the audible fallback instead of leaving playback with a null destination.
 */
export function clearInvalidMidiOutputRoutes<TTrack extends MidiOutputRoutingTrack>(
    tracks: readonly TTrack[]
): TTrack[] {
    const invalidIds = collectInvalidMidiOutputRouteIds(tracks);
    if (invalidIds.size === 0) {
        return [...tracks];
    }
    return tracks.map((track) => (invalidIds.has(track.id) ? { ...track, midiOutputTrackId: null } : track));
}

/**
 * Follow a structurally valid route to the first disabled MIDI track on it.
 * A disabled destination is temporarily withheld, unlike a missing, non-MIDI,
 * or cyclic route, so live input can still record and release its note.
 */
export function resolveDisabledMidiOutputDestinationTrack<TTrack extends MidiOutputRoutingTrack>(
    tracks: readonly TTrack[],
    sourceTrack: TTrack
): TTrack | null {
    const visited = new Set<string>([sourceTrack.id]);
    let currentId: string | null | undefined = sourceTrack.midiOutputTrackId;
    let disabledDestination: TTrack | null = null;
    while (currentId) {
        if (visited.has(currentId)) {
            return null;
        }
        visited.add(currentId);
        const candidate = tracks.find((track) => track.id === currentId);
        if (!candidate || !canTrackReceiveMidi(candidate)) {
            return null;
        }
        if (candidate.disabled && disabledDestination === null) {
            disabledDestination = candidate;
        }
        currentId = candidate.midiOutputTrackId;
    }
    return disabledDestination;
}

/**
 * Follow `midiOutputTrackId` from `sourceTrack` to the final destination MIDI track.
 * Returns `sourceTrack` when unrouted, or `null` on missing, non-MIDI, or cyclic routes.
 */
export function resolveMidiOutputDestinationTrack<TTrack extends MidiOutputRoutingTrack>(
    tracks: readonly TTrack[],
    sourceTrack: TTrack
): TTrack | null {
    if (!sourceTrack.midiOutputTrackId) {
        return sourceTrack;
    }
    const visited = new Set<string>([sourceTrack.id]);
    let currentId: string = sourceTrack.midiOutputTrackId;
    for (;;) {
        if (visited.has(currentId)) {
            return null;
        }
        visited.add(currentId);
        const candidate = tracks.find((track) => track.id === currentId);
        if (!candidate || candidate.disabled || !canTrackReceiveMidi(candidate)) {
            return null;
        }
        if (!candidate.midiOutputTrackId) {
            return candidate;
        }
        currentId = candidate.midiOutputTrackId;
    }
}
