//! Proves the harness tone through the real scanner and CLAP host, not
//! against its own source: discovers the cdylib through Cargo's
//! `--message-format=json-render-diagnostics` contract, copies it into a
//! fresh `.clap` bundle file, and drives it exactly the way the
//! packaged-app latency harness (#3070) will.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;

use daw_plugin_host::pinned_directory::PinnedDirectory;
use daw_plugin_host::scanner::{
    category_from_clap_features, extract_clap_metadata, scan_directory_bounded, BoundedScanErrors,
    PluginFormat,
};
use daw_plugin_host::{AudioPlugin, ClapWrapper, HostParameterUpdate};

const PLUGIN_ID: &str = "com.sourdaw.harness-tone";
const SAMPLE_RATE: f64 = 48_000.0;
const BLOCK_FRAMES: usize = 256;
const TONE_FREQUENCY_HZ: f64 = 440.0;
const DEFAULT_LEVEL: f32 = 0.25;

static CDYLIB_PATH: OnceLock<PathBuf> = OnceLock::new();

/// The cdylib this crate's own build produces, resolved through Cargo's
/// supported `--message-format=json-render-diagnostics` artifact stream and
/// cached once per test process.
fn built_cdylib_path() -> &'static Path {
    CDYLIB_PATH.get_or_init(discover_built_cdylib).as_path()
}

fn discover_built_cdylib() -> PathBuf {
    let cargo = env::var_os("CARGO").unwrap_or_else(|| OsString::from(env!("CARGO")));
    let manifest_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");

    let mut command = Command::new(cargo);
    command.args(["build", "--lib", "--manifest-path"]);
    command.arg(&manifest_path);
    command.args([
        "--locked",
        "--offline",
        "--message-format=json-render-diagnostics",
    ]);
    if !cfg!(debug_assertions) {
        command.arg("--release");
    }

    let output = command
        .output()
        .expect("cargo build should execute to locate the harness-tone cdylib");
    assert!(
        output.status.success(),
        "cargo build failed with status {}: {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );

    let stdout = String::from_utf8(output.stdout)
        .expect("cargo --message-format=json-render-diagnostics stdout should be valid UTF-8");
    parse_cdylib_artifact_from_cargo_json(&stdout, &manifest_path, cdylib_file_name())
        .expect("could not resolve the built harness-tone cdylib from cargo JSON")
}

fn parse_cdylib_artifact_from_cargo_json(
    stdout: &str,
    expected_manifest_path: &Path,
    expected_file_name: &str,
) -> Result<PathBuf, String> {
    let mut build_succeeded: Option<bool> = None;
    let mut matches: Vec<PathBuf> = Vec::new();

    for (index, line) in stdout.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let value = parse_json(trimmed)
            .map_err(|error| format!("line {} is not valid JSON: {error}", index + 1))?;
        let JsonValue::Object(fields) = value else {
            return Err(format!("line {} is not a JSON object", index + 1));
        };

        let Some(reason) = object_str(&fields, "reason") else {
            continue;
        };

        if reason == "build-finished" {
            let Some(success) = object_bool(&fields, "success") else {
                return Err(format!(
                    "line {} build-finished message is missing boolean 'success'",
                    index + 1
                ));
            };
            build_succeeded = Some(success);
            continue;
        }

        if reason != "compiler-artifact" {
            continue;
        }

        let Some(manifest_path) = object_str(&fields, "manifest_path") else {
            continue;
        };
        if !manifest_paths_match(Path::new(manifest_path), expected_manifest_path) {
            continue;
        }

        let Some(profile) = object_fields(&fields, "profile") else {
            continue;
        };
        if object_bool(profile, "test") != Some(false) {
            continue;
        }

        let Some(target) = object_fields(&fields, "target") else {
            continue;
        };
        if !array_contains_str(target, "crate_types", "cdylib")
            || !array_contains_str(target, "kind", "cdylib")
        {
            continue;
        }

        let Some(filenames) = object_array(&fields, "filenames") else {
            continue;
        };
        for filename in filenames {
            if let JsonValue::String(path) = filename {
                if file_name_any_separator(path) == Some(expected_file_name) {
                    matches.push(PathBuf::from(path));
                }
            }
        }
    }

    match build_succeeded {
        Some(true) => {}
        Some(false) => {
            return Err("cargo reported build-finished with success=false".to_owned());
        }
        None => {
            return Err("cargo JSON output did not include a build-finished message".to_owned());
        }
    }

    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 => Err(format!(
            "expected one cdylib artifact named '{expected_file_name}' for {expected_manifest_path:?}, found none"
        )),
        count => Err(format!(
            "expected one cdylib artifact named '{expected_file_name}' for {expected_manifest_path:?}, found {count}: {matches:?}"
        )),
    }
}

fn manifest_paths_match(actual: &Path, expected: &Path) -> bool {
    match (fs::canonicalize(actual), fs::canonicalize(expected)) {
        (Ok(actual_canonical), Ok(expected_canonical)) => actual_canonical == expected_canonical,
        _ => actual == expected,
    }
}

fn file_name_any_separator(path: &str) -> Option<&str> {
    let file_name = path.rsplit(['/', '\\']).next()?;
    if file_name.is_empty() {
        None
    } else {
        Some(file_name)
    }
}

enum JsonValue {
    Null,
    Bool(bool),
    Number,
    String(String),
    Array(Vec<JsonValue>),
    Object(Vec<(String, JsonValue)>),
}

fn object_get<'a>(fields: &'a [(String, JsonValue)], key: &str) -> Option<&'a JsonValue> {
    fields
        .iter()
        .find(|(field_key, _)| field_key == key)
        .map(|(_, value)| value)
}

fn object_str<'a>(fields: &'a [(String, JsonValue)], key: &str) -> Option<&'a str> {
    match object_get(fields, key) {
        Some(JsonValue::String(value)) => Some(value.as_str()),
        _ => None,
    }
}

fn object_bool(fields: &[(String, JsonValue)], key: &str) -> Option<bool> {
    match object_get(fields, key) {
        Some(JsonValue::Bool(value)) => Some(*value),
        _ => None,
    }
}

fn object_fields<'a>(
    fields: &'a [(String, JsonValue)],
    key: &str,
) -> Option<&'a [(String, JsonValue)]> {
    match object_get(fields, key) {
        Some(JsonValue::Object(entries)) => Some(entries.as_slice()),
        _ => None,
    }
}

fn object_array<'a>(fields: &'a [(String, JsonValue)], key: &str) -> Option<&'a [JsonValue]> {
    match object_get(fields, key) {
        Some(JsonValue::Array(items)) => Some(items.as_slice()),
        _ => None,
    }
}

fn array_contains_str(fields: &[(String, JsonValue)], key: &str, needle: &str) -> bool {
    object_array(fields, key).is_some_and(|items| {
        items
            .iter()
            .any(|item| matches!(item, JsonValue::String(value) if value == needle))
    })
}

fn parse_json(input: &str) -> Result<JsonValue, String> {
    let mut parser = JsonParser {
        bytes: input.as_bytes(),
        pos: 0,
    };
    parser.skip_whitespace();
    let value = parser.parse_value()?;
    parser.skip_whitespace();
    if parser.pos != parser.bytes.len() {
        return Err(format!(
            "unexpected trailing content at byte {}",
            parser.pos
        ));
    }
    Ok(value)
}

struct JsonParser<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonParser<'a> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn next_byte(&mut self) -> Result<u8, String> {
        let byte = self
            .peek()
            .ok_or_else(|| "unexpected end of JSON input".to_owned())?;
        self.pos += 1;
        Ok(byte)
    }

    fn skip_whitespace(&mut self) {
        while let Some(byte) = self.peek() {
            if matches!(byte, b' ' | b'\t' | b'\n' | b'\r') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_value(&mut self) -> Result<JsonValue, String> {
        match self.peek() {
            Some(b'n') => self.parse_literal(b"null", JsonValue::Null),
            Some(b't') => self.parse_literal(b"true", JsonValue::Bool(true)),
            Some(b'f') => self.parse_literal(b"false", JsonValue::Bool(false)),
            Some(b'"') => self.parse_string().map(JsonValue::String),
            Some(b'[') => self.parse_array().map(JsonValue::Array),
            Some(b'{') => self.parse_object().map(JsonValue::Object),
            Some(b'-' | b'0'..=b'9') => self.parse_number().map(|()| JsonValue::Number),
            Some(byte) => Err(format!("unexpected byte 0x{byte:02x} at byte {}", self.pos)),
            None => Err("unexpected end of JSON input".to_owned()),
        }
    }

    fn parse_literal(&mut self, expected: &[u8], value: JsonValue) -> Result<JsonValue, String> {
        let end = self.pos.saturating_add(expected.len());
        if self.bytes.get(self.pos..end) == Some(expected) {
            self.pos = end;
            Ok(value)
        } else {
            Err(format!("invalid literal at byte {}", self.pos))
        }
    }

    fn parse_string(&mut self) -> Result<String, String> {
        if self.next_byte()? != b'"' {
            return Err(format!("expected '\"' at byte {}", self.pos));
        }

        let mut out = String::new();
        loop {
            let byte = self.next_byte()?;
            match byte {
                b'"' => return Ok(out),
                b'\\' => {
                    let escaped = self.next_byte()?;
                    match escaped {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code_unit = self.parse_hex_u16()?;
                            let ch = if (0xD800..=0xDBFF).contains(&code_unit) {
                                if self.next_byte()? != b'\\' || self.next_byte()? != b'u' {
                                    return Err("missing low surrogate escape".to_owned());
                                }
                                let low = self.parse_hex_u16()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err("invalid low surrogate value".to_owned());
                                }
                                let combined = 0x10000
                                    + ((u32::from(code_unit - 0xD800)) << 10)
                                    + u32::from(low - 0xDC00);
                                char::from_u32(combined)
                                    .ok_or_else(|| "invalid unicode scalar value".to_owned())?
                            } else if (0xDC00..=0xDFFF).contains(&code_unit) {
                                return Err("unexpected lone low surrogate".to_owned());
                            } else {
                                char::from_u32(u32::from(code_unit))
                                    .ok_or_else(|| "invalid unicode scalar value".to_owned())?
                            };
                            out.push(ch);
                        }
                        other => {
                            return Err(format!("invalid escape sequence '\\{}'", other as char));
                        }
                    }
                }
                0x00..=0x1F => {
                    return Err(format!(
                        "unescaped control character 0x{byte:02x} in string"
                    ));
                }
                _ => {
                    let start = self.pos - 1;
                    let remaining = self
                        .bytes
                        .get(start..)
                        .ok_or_else(|| "invalid string slice".to_owned())?;
                    let ch = if byte < 0x80 {
                        byte as char
                    } else {
                        let s = std::str::from_utf8(remaining)
                            .map_err(|_| "invalid UTF-8 in JSON string".to_owned())?;
                        let ch = s
                            .chars()
                            .next()
                            .ok_or_else(|| "unexpected end of UTF-8 string".to_owned())?;
                        self.pos += ch.len_utf8() - 1;
                        ch
                    };
                    out.push(ch);
                }
            }
        }
    }

    fn parse_hex_u16(&mut self) -> Result<u16, String> {
        let mut value: u16 = 0;
        for _ in 0..4 {
            let digit = match self.next_byte()? {
                b'0'..=b'9' => u16::from(self.bytes[self.pos - 1] - b'0'),
                b'a'..=b'f' => u16::from(self.bytes[self.pos - 1] - b'a' + 10),
                b'A'..=b'F' => u16::from(self.bytes[self.pos - 1] - b'A' + 10),
                other => {
                    return Err(format!("invalid hex digit 0x{other:02x} in \\u escape"));
                }
            };
            value = (value << 4) | digit;
        }
        Ok(value)
    }

    fn parse_number(&mut self) -> Result<(), String> {
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }

        match self.next_byte()? {
            b'0' => {}
            b'1'..=b'9' => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err(format!("invalid number at byte {}", self.pos - 1)),
        }

        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !self.next_byte()?.is_ascii_digit() {
                return Err(format!("invalid fraction at byte {}", self.pos - 1));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }

        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !self.next_byte()?.is_ascii_digit() {
                return Err(format!("invalid exponent at byte {}", self.pos - 1));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }

        Ok(())
    }

    fn parse_array(&mut self) -> Result<Vec<JsonValue>, String> {
        if self.next_byte()? != b'[' {
            return Err(format!("expected '[' at byte {}", self.pos));
        }

        let mut items = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(items);
        }

        loop {
            items.push(self.parse_value()?);
            self.skip_whitespace();
            match self.next_byte()? {
                b',' => self.skip_whitespace(),
                b']' => return Ok(items),
                other => {
                    return Err(format!("expected ',' or ']' in array, found 0x{other:02x}"));
                }
            }
        }
    }

    fn parse_object(&mut self) -> Result<Vec<(String, JsonValue)>, String> {
        if self.next_byte()? != b'{' {
            return Err(format!("expected '{{' at byte {}", self.pos));
        }

        let mut fields = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(fields);
        }

        loop {
            let key = self.parse_string()?;
            self.skip_whitespace();
            if self.next_byte()? != b':' {
                return Err(format!("expected ':' after object key '{key}'"));
            }
            self.skip_whitespace();
            let value = self.parse_value()?;
            fields.push((key, value));
            self.skip_whitespace();
            match self.next_byte()? {
                b',' => self.skip_whitespace(),
                b'}' => return Ok(fields),
                other => {
                    return Err(format!(
                        "expected ',' or '}}' in object, found 0x{other:02x}"
                    ));
                }
            }
        }
    }
}

fn cdylib_file_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "libsourdaw_harness_tone.dylib"
    } else if cfg!(target_os = "windows") {
        "sourdaw_harness_tone.dll"
    } else {
        "libsourdaw_harness_tone.so"
    }
}

/// A fresh, canonical temp directory holding the built cdylib copied to
/// `Sourdaw Harness Tone.clap`, torn down on drop.
///
/// Canonicalized because `daw-plugin-host`'s scan policy refuses a symlinked
/// temp root on macOS (`/tmp` -> `/private/tmp`), and joining a fully unique
/// suffix onto the canonical root keeps every test's bundle write-disjoint.
struct InstalledPlugin {
    bundle_path: PathBuf,
    root: PathBuf,
}

impl InstalledPlugin {
    fn create(test_name: &str) -> Self {
        let root = fs::canonicalize(env::temp_dir())
            .expect("the temp directory should resolve")
            .join(unique_root_name(test_name));
        fs::create_dir_all(&root).expect("the temp scan root should be created");

        let source = built_cdylib_path();
        assert!(
            source.exists(),
            "the harness-tone cdylib must be built before this test runs: {source:?}"
        );
        assert!(
            source.is_file(),
            "the harness-tone cdylib artifact must be a regular file: {source:?}"
        );
        let bundle_path = root.join("Sourdaw Harness Tone.clap");
        fs::copy(source, &bundle_path).expect("the cdylib should copy into the bundle path");

        Self { bundle_path, root }
    }
}

impl Drop for InstalledPlugin {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn unique_root_name(test_name: &str) -> String {
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("the system clock should be after the unix epoch")
        .as_nanos();
    format!(
        "sourdaw-harness-tone-{test_name}-{}-{unique_suffix}",
        std::process::id()
    )
}

fn silent_stereo_block() -> ([f32; BLOCK_FRAMES], [f32; BLOCK_FRAMES]) {
    ([0.0; BLOCK_FRAMES], [0.0; BLOCK_FRAMES])
}

fn peak_abs(channel: &[f32]) -> f32 {
    channel
        .iter()
        .fold(0.0f32, |max, &sample| max.max(sample.abs()))
}

#[test]
fn the_scanner_lists_one_effect_descriptor() {
    let plugin = InstalledPlugin::create("scanner-lists-one-effect");

    let rows = extract_clap_metadata(&plugin.bundle_path).expect("metadata should extract");
    assert_eq!(rows.len(), 1, "the bundle declares exactly one plugin");

    let row = &rows[0];
    assert_eq!(row.id, PLUGIN_ID);
    assert_eq!(category_from_clap_features(&row.features), "effect");
}

#[test]
fn the_scanner_walk_lists_the_flat_clap_as_a_candidate() {
    let plugin = InstalledPlugin::create("scanner-walk-lists-the-flat-clap");

    let mut candidates = Vec::new();
    let mut errors = BoundedScanErrors::new(usize::MAX);
    let mut notices = Vec::new();
    let budget = (
        usize::MAX,
        Instant::now() + std::time::Duration::from_secs(5),
    );
    scan_directory_bounded(
        &PinnedDirectory::open(&plugin.root).expect("the canonical temp root should open"),
        &mut candidates,
        &mut errors,
        &mut notices,
        budget,
    );

    assert!(
        errors.is_empty(),
        "the walk should not report errors over a plain temp directory: {errors:?}"
    );
    assert_eq!(
        candidates.len(),
        1,
        "the walk should list exactly the one flat .clap file: {candidates:?}"
    );
    assert_eq!(candidates[0].path, plugin.bundle_path);
    assert_eq!(candidates[0].format, PluginFormat::Clap);
}

#[test]
fn the_tone_is_a_phase_continuous_stereo_sine() {
    let plugin = InstalledPlugin::create("phase-continuous-sine");
    let path = plugin
        .bundle_path
        .to_str()
        .expect("the path should be utf8");
    let mut wrapper = ClapWrapper::new(path, PLUGIN_ID, SAMPLE_RATE)
        .expect("the plugin should load and activate");

    let (silent_left, silent_right) = silent_stereo_block();
    let inputs: [&[f32]; 2] = [&silent_left, &silent_right];

    let (mut left_one, mut right_one) = silent_stereo_block();
    {
        let mut outputs: [&mut [f32]; 2] = [&mut left_one, &mut right_one];
        wrapper.process(&inputs, &mut outputs, BLOCK_FRAMES);
    }

    let (mut left_two, mut right_two) = silent_stereo_block();
    {
        let mut outputs: [&mut [f32]; 2] = [&mut left_two, &mut right_two];
        wrapper.process(&inputs, &mut outputs, BLOCK_FRAMES);
    }

    let peak_left = peak_abs(&left_one);
    let peak_right = peak_abs(&right_one);
    assert!(
        (peak_left - DEFAULT_LEVEL).abs() < 1e-3,
        "left peak was {peak_left}, expected {DEFAULT_LEVEL}"
    );
    assert!(
        (peak_right - DEFAULT_LEVEL).abs() < 1e-3,
        "right peak was {peak_right}, expected {DEFAULT_LEVEL}"
    );

    assert_eq!(
        left_one, right_one,
        "block one: left must equal right sample-for-sample"
    );
    assert_eq!(
        left_two, right_two,
        "block two: left must equal right sample-for-sample"
    );

    let expected_first_sample_of_block_two = (f64::from(DEFAULT_LEVEL)
        * (std::f64::consts::TAU * TONE_FREQUENCY_HZ * BLOCK_FRAMES as f64 / SAMPLE_RATE).sin())
        as f32;
    assert!(
        (left_two[0] - expected_first_sample_of_block_two).abs() < 1e-4,
        "block two's first sample was {}, expected {} (phase continuity)",
        left_two[0],
        expected_first_sample_of_block_two
    );
}

#[test]
fn level_scales_the_tone() {
    let plugin = InstalledPlugin::create("level-scales-the-tone");
    let path = plugin
        .bundle_path
        .to_str()
        .expect("the path should be utf8");
    let mut wrapper = ClapWrapper::new(path, PLUGIN_ID, SAMPLE_RATE)
        .expect("the plugin should load and activate");

    let (silent_left, silent_right) = silent_stereo_block();
    let inputs: [&[f32]; 2] = [&silent_left, &silent_right];

    // One block at the default level, so the parameter update below is a
    // real change rather than a no-op against a plugin still on its default.
    let (mut warm_left, mut warm_right) = silent_stereo_block();
    {
        let mut outputs: [&mut [f32]; 2] = [&mut warm_left, &mut warm_right];
        wrapper.process(&inputs, &mut outputs, BLOCK_FRAMES);
    }
    assert!((peak_abs(&warm_left) - DEFAULT_LEVEL).abs() < 1e-3);

    let updates = [HostParameterUpdate {
        param_id: 0,
        value: 0.5,
        sample_offset: 0,
    }];
    let (mut left, mut right) = silent_stereo_block();
    {
        let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];
        wrapper.process_with_parameter_updates(&inputs, &mut outputs, BLOCK_FRAMES, &updates);
    }

    let peak = peak_abs(&left);
    assert!((peak - 0.5).abs() < 1e-3, "peak was {peak}, expected 0.5");
}

#[cfg(test)]
mod cargo_json_artifact_tests {
    use super::*;

    const MANIFEST: &str = "/workspace/crates/sourdaw-harness-tone/Cargo.toml";
    const OTHER_MANIFEST: &str = "/workspace/crates/other-crate/Cargo.toml";

    #[test]
    fn resolves_cdylib_from_dependency_and_rlib_stream() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/other-crate/Cargo.toml","target":{"kind":["lib"],"crate_types":["lib"],"name":"other"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libother.rlib"]}"#,
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["cdylib","rlib"],"crate_types":["cdylib","rlib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_tone.rlib","/workspace/target/debug/deps/libsourdaw_harness_tone.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let resolved = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect("should resolve the cdylib artifact");
        assert_eq!(
            resolved,
            PathBuf::from("/workspace/target/debug/deps/libsourdaw_harness_tone.dylib")
        );
    }

    #[test]
    fn resolves_windows_cdylib_with_escaped_backslashes() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"C:\\workspace\\crates\\sourdaw-harness-tone\\Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["C:\\workspace\\target\\debug\\sourdaw_harness_tone.dll.lib","C:\\workspace\\target\\debug\\sourdaw_harness_tone.dll","C:\\workspace\\target\\debug\\libsourdaw_harness_tone.rlib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let resolved = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(r"C:\workspace\crates\sourdaw-harness-tone\Cargo.toml"),
            "sourdaw_harness_tone.dll",
        )
        .expect("should resolve the Windows DLL artifact");
        assert_eq!(
            resolved,
            PathBuf::from(r"C:\workspace\target\debug\sourdaw_harness_tone.dll")
        );
    }

    #[test]
    fn rejects_missing_cdylib_artifact() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["rlib"],"crate_types":["rlib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_tone.rlib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.so",
        )
        .expect_err("should reject missing cdylib");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_ambiguous_cdylib_artifacts() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_tone.dylib"]}"#,
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_tone.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject ambiguous cdylib matches");
        assert!(error.contains("found 2"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_test_profile_artifacts() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"},"profile":{"test":true},"filenames":["/workspace/target/debug/deps/libsourdaw_harness_tone.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject profile.test=true artifacts");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_cdylib_from_another_manifest() {
        let stdout = [
            format!(
                r#"{{"reason":"compiler-artifact","manifest_path":"{OTHER_MANIFEST}","target":{{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"}},"profile":{{"test":false}},"filenames":["/workspace/target/debug/libsourdaw_harness_tone.dylib"]}}"#
            ),
            r#"{"reason":"build-finished","success":true}"#.to_owned(),
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject artifact from another manifest");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_failed_or_missing_build_finished() {
        let artifact = r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["cdylib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_tone.dylib"]}"#;

        let failed_stdout =
            format!("{artifact}\n{{\"reason\":\"build-finished\",\"success\":false}}");
        let failed_error = parse_cdylib_artifact_from_cargo_json(
            &failed_stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject build-finished success=false");
        assert!(
            failed_error.contains("success=false"),
            "unexpected error: {failed_error}"
        );

        let missing_error = parse_cdylib_artifact_from_cargo_json(
            artifact,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject missing build-finished");
        assert!(
            missing_error.contains("build-finished"),
            "unexpected error: {missing_error}"
        );
    }

    #[test]
    fn rejects_malformed_json() {
        let error = parse_cdylib_artifact_from_cargo_json(
            "{not valid json",
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject malformed JSON");
        assert!(
            error.contains("not valid JSON"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn rejects_cdylib_crate_type_when_target_kind_is_rlib() {
        let stdout = [
            r#"{"reason":"compiler-artifact","manifest_path":"/workspace/crates/sourdaw-harness-tone/Cargo.toml","target":{"kind":["rlib"],"crate_types":["cdylib"],"name":"sourdaw_harness_tone"},"profile":{"test":false},"filenames":["/workspace/target/debug/libsourdaw_harness_tone.dylib"]}"#,
            r#"{"reason":"build-finished","success":true}"#,
        ]
        .join("\n");

        let error = parse_cdylib_artifact_from_cargo_json(
            &stdout,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject target kind rlib even if crate_types includes cdylib");
        assert!(error.contains("found none"), "unexpected error: {error}");
    }

    #[test]
    fn rejects_non_object_json_line() {
        let error = parse_cdylib_artifact_from_cargo_json(
            "[]",
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject non-object JSON line");
        assert!(
            error.contains("not a JSON object"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn rejects_trailing_garbage_after_json() {
        let error = parse_cdylib_artifact_from_cargo_json(
            r#"{"reason":"build-finished","success":true} trailing"#,
            Path::new(MANIFEST),
            "libsourdaw_harness_tone.dylib",
        )
        .expect_err("should reject trailing garbage after valid JSON");
        assert!(
            error.contains("not valid JSON"),
            "unexpected error: {error}"
        );
    }
}
