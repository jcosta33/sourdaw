//! The bound on an instance id, checked where an instance is created.
//!
//! The renderer's `plugins-attached` listener drops an id outside this bound
//! (`onNativePluginsAttached.ts`), so native must never create state under one:
//! an instance parked dormant under such an id would be attached and reported
//! under a name the renderer discards.

use std::fmt;

/// The longest instance id, counted in UTF-16 code units. Mirrored by
/// `MAX_INSTANCE_ID_LENGTH` in `onNativePluginsAttached.ts`; the app mints
/// `<16-hex plugin id>-<uuid>`, 53 characters.
pub(crate) const MAX_INSTANCE_ID_UTF16_UNITS: usize = 256;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum InstanceIdRefusal {
    Empty,
    TooLong,
}

impl fmt::Display for InstanceIdRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("plugin instance id is empty"),
            Self::TooLong => write!(
                f,
                "plugin instance id is longer than {MAX_INSTANCE_ID_UTF16_UNITS} characters"
            ),
        }
    }
}

/// Refuse an empty id or one longer than [`MAX_INSTANCE_ID_UTF16_UNITS`].
///
/// The length is counted in UTF-16 code units, not bytes or scalar values,
/// because the renderer's `string.length` counts them and the two bounds must
/// agree on every id.
pub(crate) fn check_instance_id(instance_id: &str) -> Result<(), InstanceIdRefusal> {
    if instance_id.is_empty() {
        return Err(InstanceIdRefusal::Empty);
    }
    if instance_id.encode_utf16().count() > MAX_INSTANCE_ID_UTF16_UNITS {
        return Err(InstanceIdRefusal::TooLong);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bound_is_decided_per_id() {
        // Astral characters are two UTF-16 units and three or four UTF-8 bytes,
        // so a byte or scalar count would decide these rows differently.
        let astral_at_bound = "\u{1F3B9}".repeat(128);
        let astral_over_bound = format!("{astral_at_bound}x");
        let multibyte_at_bound = "\u{00E9}".repeat(256);
        let rows: [(&str, String, Result<(), InstanceIdRefusal>); 6] = [
            ("empty", String::new(), Err(InstanceIdRefusal::Empty)),
            ("one unit", "a".to_string(), Ok(())),
            ("exactly 256", "x".repeat(256), Ok(())),
            ("257", "x".repeat(257), Err(InstanceIdRefusal::TooLong)),
            ("256 units of astral characters", astral_at_bound, Ok(())),
            (
                "257 units with an astral character",
                astral_over_bound,
                Err(InstanceIdRefusal::TooLong),
            ),
        ];
        for (name, id, expected) in rows {
            assert_eq!(check_instance_id(&id), expected, "{name}");
        }
        assert_eq!(
            check_instance_id(&multibyte_at_bound),
            Ok(()),
            "512 bytes, 256 units"
        );
    }
}
