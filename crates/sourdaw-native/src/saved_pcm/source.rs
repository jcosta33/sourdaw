use std::io::{self, Read, Seek, SeekFrom};

use daw_engine::playback_windows::{
    PlaybackCompletionError, PlaybackReadError, PlaybackWindowRequest,
};
use daw_engine::timeline::{ClipPlacement, ClipPlayback, TimelineClip};

use super::admission::snapshot;
use super::{SavedPcmError, SavedPcmGeneration, SavedPcmSource, SCRATCH_BYTES};

impl SavedPcmSource {
    pub fn admit(
        generation: SavedPcmGeneration,
        native_rate: u32,
        clip_id: usize,
        placement: ClipPlacement,
        playback: ClipPlayback,
    ) -> Result<(Box<TimelineClip>, Self), SavedPcmError> {
        let SavedPcmGeneration {
            channels,
            hashes,
            frames,
            source_rate,
            revision,
        } = generation;
        if placement
            .start_frame
            .checked_add(placement.length_frames)
            .is_none()
            || placement
                .source_offset_frames
                .checked_add(placement.length_frames)
                .is_none()
        {
            return Err(SavedPcmError::InvalidMetadata);
        }
        let bytes = frames
            .checked_mul(4)
            .filter(|_| frames > 0)
            .ok_or(SavedPcmError::InvalidMetadata)?;
        bytes.checked_mul(2).ok_or(SavedPcmError::InvalidMetadata)?;
        if source_rate == 0 || source_rate != native_rate || playback.playback_rate != 1.0 {
            return Err(SavedPcmError::InvalidMetadata);
        }
        let mut scratch = vec![0; SCRATCH_BYTES].into_boxed_slice();
        let [left, right] = channels;
        let left = snapshot(left, hashes[0], bytes, &mut scratch[..])?;
        let right = snapshot(right, hashes[1], bytes, &mut scratch[..])?;
        let (clip, reader) =
            TimelineClip::new_windowed(clip_id, placement, playback, revision, frames)
                .ok_or(SavedPcmError::InvalidMetadata)?;
        Ok((
            clip,
            Self {
                channels: [left, right],
                frames,
                revision,
                scratch,
                reader,
                last_reads: [(0, 0); 2],
            },
        ))
    }
    pub fn next_request(&mut self) -> Option<PlaybackWindowRequest> {
        self.reader.next_request()
    }
    /// Byte offsets and actual bytes read by the last completion, in channel order.
    pub fn last_reads(&self) -> [(u64, usize); 2] {
        self.last_reads
    }
    pub fn is_closed(&self) -> bool {
        self.reader.is_closed()
    }
    pub fn diagnostics(&mut self) -> daw_engine::playback_windows::PlaybackWindowDiagnostics {
        self.reader.diagnostics()
    }
    pub fn complete(
        &mut self,
        request: PlaybackWindowRequest,
    ) -> Result<(), PlaybackCompletionError> {
        let channels = &mut self.channels;
        let scratch = &mut self.scratch;
        let frames = self.frames;
        let last_reads = &mut self.last_reads;
        *last_reads = [(0, 0); 2];
        self.reader.complete(request, self.revision, |pcm| {
            let end = request
                .start_frame
                .checked_add(request.frames as u64)
                .ok_or(PlaybackReadError::Failed)?;
            if end > frames || pcm.len() != request.frames {
                return Err(PlaybackReadError::Failed);
            }
            let offset = request
                .start_frame
                .checked_mul(4)
                .ok_or(PlaybackReadError::Failed)?;
            for (channel, file) in channels.iter_mut().enumerate() {
                file.seek(SeekFrom::Start(offset))
                    .map_err(|_| PlaybackReadError::Failed)?;
                last_reads[channel].0 = offset;
                for chunk in pcm.chunks_mut(SCRATCH_BYTES / 4) {
                    let bytes = &mut scratch[..chunk.len() * 4];
                    let mut read = 0;
                    while read < bytes.len() {
                        let n = match file.read(&mut bytes[read..]) {
                            Ok(n) => n,
                            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                            Err(_) => return Err(PlaybackReadError::Failed),
                        };
                        if n == 0 {
                            return Err(PlaybackReadError::Failed);
                        }
                        read += n;
                        last_reads[channel].1 += n;
                    }
                    let (words, _) = bytes.as_chunks::<4>();
                    for (sample, raw) in chunk.iter_mut().zip(words) {
                        sample[channel] = f32::from_le_bytes(*raw);
                    }
                }
            }
            Ok(pcm.len())
        })
    }
}
