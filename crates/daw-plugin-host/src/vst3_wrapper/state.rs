//! The two-chunk VST3 state container.

use super::*;

// ---------------------------------------------------------------------------
// Two-chunk state container
// ---------------------------------------------------------------------------

/// Pack a VST3 instance's component and controller chunks into the single
/// opaque blob the seam stores.
///
/// VST3 splits state in two on purpose: the processor's chunk is what the audio
/// engine needs, and the controller's is editor-side presentation the processor
/// must never be handed. Concatenating them without a boundary would make one
/// unrecoverable, and storing only the component chunk would silently lose every
/// editor-only setting on reload — so the container is versioned from the first
/// release rather than after the first migration.
pub fn encode_state(component: &[u8], controller: &[u8]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(STATE_HEADER_BYTES + component.len() + controller.len());
    encoded.extend_from_slice(STATE_MAGIC);
    encoded.extend_from_slice(&STATE_VERSION.to_le_bytes());
    encoded.extend_from_slice(&(component.len() as u32).to_le_bytes());
    encoded.extend_from_slice(&(controller.len() as u32).to_le_bytes());
    encoded.extend_from_slice(component);
    encoded.extend_from_slice(controller);
    encoded
}

/// Split a stored blob back into the two chunks, refusing anything this host did
/// not write.
pub fn decode_state(encoded: &[u8]) -> Result<(Vec<u8>, Vec<u8>), Vst3Error> {
    if encoded.len() < STATE_HEADER_BYTES {
        return Err(Vst3Error::StateTooShort);
    }
    if &encoded[..4] != STATE_MAGIC {
        return Err(Vst3Error::StateForeign);
    }
    let version = u16::from_le_bytes([encoded[4], encoded[5]]);
    if version != STATE_VERSION {
        return Err(Vst3Error::StateNewerVersion { version });
    }
    let component_len =
        u32::from_le_bytes([encoded[6], encoded[7], encoded[8], encoded[9]]) as usize;
    let controller_len =
        u32::from_le_bytes([encoded[10], encoded[11], encoded[12], encoded[13]]) as usize;
    let expected = STATE_HEADER_BYTES
        .checked_add(component_len)
        .and_then(|total| total.checked_add(controller_len))
        .ok_or(Vst3Error::StateImpossibleLength)?;
    if encoded.len() < expected {
        return Err(Vst3Error::StateTruncated);
    }
    let component_end = STATE_HEADER_BYTES + component_len;
    Ok((
        encoded[STATE_HEADER_BYTES..component_end].to_vec(),
        encoded[component_end..component_end + controller_len].to_vec(),
    ))
}
