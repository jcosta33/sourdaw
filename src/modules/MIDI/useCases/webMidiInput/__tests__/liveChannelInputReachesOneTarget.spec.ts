/**
 * Live channel input reaches one target (#7685).
 *
 * Every live channel voice message goes to the hosted instrument by one route,
 * `forwardLiveChannelMessageToHostedSink`, which resolves the same sink a live
 * note-on resolves. The release of what the player holds there is asked for
 * only when input stops reaching that sink, and it is only correct while no
 * second route sends a channel message to an instrument: a message that
 * reached a device by another path would leave a hold nobody releases.
 * This walks `src/` so a new sender reds here and is judged against the
 * release law before it ships.
 */

import { type Dirent, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

const SRC_ROOT = join(import.meta.dirname, '../../../../..');

const FORWARD_ROUTE = 'modules/MIDI/useCases/webMidiInput/forwardLiveChannelMessageToHostedSink.ts';

/** Where the engine seam is named: the seam itself, its barrel, the two readers of its type and the MIDI wiring. */
const SEND_SEAM_NAMED_IN = [
    'modules/AudioEngine/useCases/index.ts',
    'modules/AudioEngine/useCases/livePlayback/releaseNativeLiveHolds.ts',
    'modules/AudioEngine/useCases/livePlayback/sendNativeLiveMidiChannel.ts',
    'modules/MIDI/useCases/webMidiInput/forwardLiveChannelMessageToHostedSink.ts',
    'modules/MIDI/useCases/webMidiInput/midiMessageHandlerDependencies.ts',
    'modules/MIDI/useCases/webMidiInput/readHoldsLetGoByMessage.ts',
];

/** Where the wire command is built or carried: the model, the serializer, the offline backend and the seam. */
const WIRE_KIND_NAMED_IN = [
    'modules/AudioEngine/models/AudioGraph/AudioGraphMidiContract.ts',
    'modules/AudioEngine/repositories/nativeGraph/serializeAudioGraphCommand.ts',
    'modules/AudioEngine/useCases/livePlayback/sendNativeLiveMidiChannel.ts',
    'modules/AudioEngine/useCases/offlineRender/createWebAudioOfflineBackend.ts',
];

function isDirectoryEntry(entry: Dirent, path: string): boolean {
    return entry.isSymbolicLink() ? statSync(path).isDirectory() : entry.isDirectory();
}

function isProductionSource(name: string): boolean {
    return (name.endsWith('.ts') || name.endsWith('.tsx')) && !name.includes('.spec.');
}

function collectSources(directory: string, into: string[]): string[] {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (isDirectoryEntry(entry, path)) {
            if (entry.name !== '__tests__' && entry.name !== 'node_modules') {
                collectSources(path, into);
            }
            continue;
        }
        if (isProductionSource(entry.name)) {
            into.push(path);
        }
    }
    return into;
}

describe('live channel input reaches one target (#7685)', () => {
    const sources = new Map<string, string>();

    beforeAll(() => {
        for (const path of collectSources(SRC_ROOT, [])) {
            sources.set(relative(SRC_ROOT, path), readFileSync(path, 'utf8'));
        }
    });

    function filesContaining(text: string): string[] {
        const paths = Array.from(sources.keys()).filter((path) => sources.get(path)?.includes(text));
        return paths.sort();
    }

    it('names the channel-message seam only where the one forwarding route is wired', () => {
        expect(filesContaining('sendNativeLiveMidiChannel')).toEqual(SEND_SEAM_NAMED_IN);
    });

    it('calls the seam from the one forwarding route and nowhere else', () => {
        expect(filesContaining('.sendNativeLiveMidiChannel(')).toEqual([FORWARD_ROUTE]);
    });

    it('builds the wire command only where the model, the serializer, the offline backend and the seam name it', () => {
        expect(filesContaining("'send-midi-channel'")).toEqual(WIRE_KIND_NAMED_IN);
    });

    it('resolves the target through the instrument track a live note-on resolves', () => {
        const route = sources.get(FORWARD_ROUTE) ?? '';

        expect(route).toContain('getTargetTrackId()');
        expect(route).toContain('resolveInstrumentTrack(');
        expect(route).toContain('resolveHostedLiveSink(');
    });
});
