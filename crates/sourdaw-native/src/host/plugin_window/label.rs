use std::sync::atomic::{AtomicU64, Ordering};

/// Label the shell gives the DAW's own window.
///
/// Shared with the shell because editor ownership is decided against it: the
/// editor window is *owned* by this window, and ownership is a destruction
/// cascade as well as a z-order relationship.
pub const MAIN_WINDOW_LABEL: &str = "main";

/// Label prefix every plugin editor window is created under.
pub const PLUGIN_WINDOW_LABEL_PREFIX: &str = "plugin-";

/// The window label for one *opening* of one instance's editor.
///
/// Two parts, separated by `:`. The instance id is escaped into the label
/// charset, and `open_sequence` — a number no two openings in this process share
/// — follows it.
///
/// The sequence is what makes a label name an opening rather than an instance.
/// An editor can be closed and reopened, and the shell reports a close by
/// echoing back the label it was given; a label that was a pure function of the
/// instance id would make the report for a window that is already gone
/// indistinguishable from a report for the editor that replaced it, and acting
/// on it would tear down the live editor. With the sequence in the label, the
/// recorded label and a superseded report simply do not match.
///
/// The separator is safe because the escaping below never emits `:` — it is
/// encoded as `-c` — so the two parts cannot be confused for one another and the
/// whole label stays injective.
///
/// Dots and colons are escaped because window labels are restricted to a smaller
/// alphabet than instance ids are: labels accept only ASCII alphanumerics,
/// `-`, `/`, `:` and `_`. The charset is the crate's own label contract
/// (inherited from the strictest shell that ever consumed it), so a label is
/// safe to hand any shell verbatim. Instance ids do not come from a
/// controlled vocabulary — they are lossy-decoded (`CStr::to_string_lossy`)
/// from a vendor-supplied CLAP descriptor id, so anything can appear: spaces,
/// arbitrary punctuation, `U+FFFD` from invalid UTF-8.
///
/// The escaping is injective, which a flat character substitution is not: two
/// instance ids that differ only in which of `.`, `:` or `-` they use — e.g.
/// `"a.b"`, `"a:b"`, `"a-b"` — must not collapse onto the same label, or the
/// second instance's editor either refuses to open ("already open") or is
/// addressed through the first instance's window on close/destroy. `-` is the
/// escape character:
///
/// - a literal `-` is doubled to `--`
/// - `.` becomes `-d`, `:` becomes `-c`
/// - every other character outside `{ASCII alphanumeric, '/', '_'}` — the
///   catch-all for anything a vendor descriptor id can contain — becomes the
///   fixed-width unit `-x` followed by its Unicode scalar value as six lowercase
///   hex digits (`-x000020` for a space, `-x01f4a9` for a four-byte code point)
///
/// Every escape unit starts with `-` and is a fixed length once its second
/// character (`-`, `d`, `c`, or `x`) is known, so `-` never appears in the
/// output except as the start of one of these four unambiguous units. The
/// encoding can therefore be scanned left to right and unambiguously decoded
/// back into the original id. A function with a well-defined left inverse is
/// injective, so distinct ids always produce distinct labels — and every
/// character in the output is inside the label charset.
pub fn plugin_editor_window_label(instance_id: &str, open_sequence: u64) -> String {
    let mut escaped = String::with_capacity(instance_id.len());
    for ch in instance_id.chars() {
        match ch {
            '-' => escaped.push_str("--"),
            '.' => escaped.push_str("-d"),
            ':' => escaped.push_str("-c"),
            other if other.is_ascii_alphanumeric() || other == '/' || other == '_' => {
                escaped.push(other)
            }
            other => escaped.push_str(&format!("-x{:06x}", other as u32)),
        }
    }
    format!(
        "{}{}:{}",
        PLUGIN_WINDOW_LABEL_PREFIX, escaped, open_sequence
    )
}

/// Claim the next editor-opening sequence number.
///
/// Process-global and monotonic, so no two openings — of one instance or of
/// different ones — ever share a label. Not per instance: an instance id is
/// reusable across a load/unload cycle, and a counter that restarted with it
/// would hand a fresh editor a label a stale close report still names.
pub fn next_editor_open_sequence() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}
