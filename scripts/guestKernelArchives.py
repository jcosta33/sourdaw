#!/usr/bin/env python3
"""Resolve, verify and install the sequencer guest's archives against Ubuntu APT metadata.

The `kernel` set is the generic image and matching modules the guest boots. The
`tools` set is whatever APT would add to install the guest tools on this runner.
"""

import argparse
import hashlib
import itertools
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

GUEST_TOOLS = ("qemu-system-x86", "virtme-ng", "busybox-static")
TOOL_INSTALL = ("apt-get", "install", "-y", "--no-install-recommends")
APT_ARCHIVE_DIRECTORY = Path("/var/cache/apt/archives")
# The manifest fields that identify an archive set. The cache key covers these alone.
IDENTITY_FIELDS = ("spec", "size", "sha256")

# The two sources share the consumer action step's 15 minutes. The APT mirror
# gets 4 minutes (at most 285 s with the manager's drain and observation grace)
# and the Ubuntu archive 6 minutes in total, which leaves over 4 minutes for
# resolving, the cache lookup and hashing.
MIRROR_DEADLINE = "4m"
UBUNTU_ARCHIVE = "http://archive.ubuntu.com/ubuntu/"
UBUNTU_ARCHIVE_SECONDS = 360
# apt-get reports its own failures as 100 and the hosted installer its deadline
# as 124. Any other status refuses the runner's package state or a cancellation.
MIRROR_FAILURES = {100: "apt-get exited 100", 124: f"timed out after {MIRROR_DEADLINE}"}

POOL_PATH = re.compile(r"pool/(?:[A-Za-z0-9+~_-][A-Za-z0-9+.~_%-]*/)*[A-Za-z0-9+~_-][A-Za-z0-9+.~_%-]*\.deb")
SIMULATED_INSTALL = re.compile(
    r"Inst (?P<name>[a-z0-9][a-z0-9+.-]*)(?::[a-z0-9-]+)?"
    r" (?:\[[^\]]*\] )?"
    r"\((?P<version>\S+) [^()]*\[(?P<arch>[a-z0-9-]+)\]\)"
    r"(?: \[[^\]]*\])*\s*"
)


def trusted_archive(records, sources, candidate):
    name = candidate.parent_pkg.name
    version = candidate.ver_str
    arch = candidate.arch
    fingerprints = set()
    for entry in candidate.file_list:
        package_file, _ = entry
        index = sources.find_index(package_file)
        if index is None or not index.is_trusted or package_file.origin != "Ubuntu":
            continue
        records.lookup(entry)
        if (records["Package"], records["Version"], records["Architecture"]) != (name, version, arch):
            raise ValueError(f"Ubuntu archive record does not match {name}:{arch}={version}")
        digest = records["SHA256"]
        size_text = records["Size"]
        if not re.fullmatch(r"[a-f0-9]{64}", digest) or not re.fullmatch(r"[1-9][0-9]*", size_text):
            raise ValueError(f"{name} has invalid integrity metadata")
        size = int(size_text)
        filename = records["Filename"]
        if not POOL_PATH.fullmatch(filename):
            raise ValueError(f"{name} has no plain Ubuntu pool path: {filename!r}")
        fingerprints.add((size, digest, filename, architecture_variant(records, name)))
    if len(fingerprints) != 1:
        raise ValueError(f"{name} must have one unambiguous trusted Ubuntu archive")
    size, digest, filename, variant = fingerprints.pop()
    return {
        "spec": f"{name}:{arch}={version}",
        "size": size,
        "sha256": digest,
        "filename": filename,
        # APT's own archive name, which the pool name is not: it keeps the epoch
        # and names a variant build after its variant.
        "file": f"{name}_{version.replace(':', '%3a')}_{variant or arch}.deb",
    }


def architecture_variant(records, name):
    # python-apt reads an absent field as "" and counts only a filled one as present.
    if "Architecture-Variant" not in records:
        return None
    variant = records["Architecture-Variant"]
    if not re.fullmatch(r"[a-z0-9]+", variant):
        raise ValueError(f"{name} has an unexpected architecture variant: {variant!r}")
    return variant


def apt_metadata():
    import apt_pkg

    apt_pkg.init()
    cache = apt_pkg.Cache(None)
    records = apt_pkg.PackageRecords(cache)
    sources = apt_pkg.SourceList()
    sources.read_main_list()
    return apt_pkg, cache, records, sources, apt_pkg.config.find("APT::Architecture")


def resolve_archives():
    apt_pkg, cache, records, sources, arch = apt_metadata()
    policy = apt_pkg.Policy(cache)
    if not policy.read_pinfile(apt_pkg.config.find_file("Dir::Etc::Preferences")):
        raise ValueError("Could not read the APT preferences")
    if not policy.read_pindir(apt_pkg.config.find_dir("Dir::Etc::PreferencesParts")):
        raise ValueError("Could not read the APT preferences directory")

    def candidate(name):
        version = policy.get_candidate_ver(cache[f"{name}:{arch}"])
        if version is None or version.arch != arch:
            raise ValueError(f"No APT candidate for {name}:{arch}")
        return version

    virtual_image = candidate("linux-image-virtual")
    trusted_archive(records, sources, virtual_image)
    images = [
        name
        for group in virtual_image.depends_list_str.get("Depends", [])
        for name, _, _ in group
        if re.fullmatch(r"linux-image-[0-9][a-z0-9.+-]*-generic", name)
    ]
    if len(images) != 1:
        raise ValueError("linux-image-virtual must depend on exactly one generic kernel image")
    kernel = images[0].removeprefix("linux-image-")
    image = candidate(images[0])
    modules = candidate(f"linux-modules-{kernel}")
    if image.ver_str != modules.ver_str:
        raise ValueError(f"Image and modules report different APT versions for {kernel}")
    archives = [trusted_archive(records, sources, package) for package in (image, modules)]
    return kernel, archives


def tool_archives(simulation, cache, records, sources, native):
    """The archives behind each `Inst` line of an APT simulation."""
    archives = []
    for line in simulation.splitlines():
        if not line.startswith("Inst "):
            continue
        install = SIMULATED_INSTALL.fullmatch(line)
        if not install or install["arch"] not in (native, "all"):
            raise ValueError(f"Could not parse the APT simulation line: {line!r}")
        name, number, arch = install["name"], install["version"], install["arch"]
        # APT files architecture-independent versions under the native package.
        key = f"{name}:{native}"
        versions = cache[key].version_list if key in cache else []
        candidate = next((item for item in versions if (item.ver_str, item.arch) == (number, arch)), None)
        if candidate is None:
            raise ValueError(f"The APT cache has no {name}:{arch}={number}")
        archive = trusted_archive(records, sources, candidate)
        archives.append({**archive, "spec": f"{name}:{native}={number}"})
    return archives


def resolve_tools():
    _, cache, records, sources, arch = apt_metadata()
    # APT alone decides what installing the tools would add.
    try:
        simulation = subprocess.run(
            ["apt-get", "--simulate", *TOOL_INSTALL[1:], *GUEST_TOOLS],
            check=True, capture_output=True, text=True, env={**os.environ, "LC_ALL": "C"},
        )
    except subprocess.CalledProcessError as error:
        # APT names the cause on either stream, and the exit handler keeps only the status.
        print(error.stdout, end="", flush=True)
        print(error.stderr, end="", file=sys.stderr, flush=True)
        raise
    return tool_archives(simulation.stdout, cache, records, sources, arch)


def file_identity(path):
    with path.open("rb") as stream:
        hasher = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            hasher.update(chunk)
    return path.lstat().st_size, hasher.hexdigest()


def verified_archives(directory, archives):
    try:
        if not stat.S_ISDIR(directory.lstat().st_mode):
            return False
        files = list(itertools.islice(directory.iterdir(), len(archives) + 1))
        if len(files) != len(archives):
            return False
        expected = {(archive["size"], archive["sha256"]) for archive in archives}
        actual = set()
        for path in files:
            info = path.lstat()
            if path.suffix != ".deb" or not stat.S_ISREG(info.st_mode):
                return False
            if not any(info.st_size == size for size, _ in expected):
                return False
            actual.add(file_identity(path))
        return actual == expected
    except OSError:
        return False


def download_from_mirror(archives, directory):
    subprocess.run([
        "sudo", "env", f"PATH={os.environ['PATH']}", "bash", "scripts/aptWithoutMicrosoftFeed.sh",
        "--deadline", MIRROR_DEADLINE, "--", "env", f"--chdir={directory}", "apt-get", "download",
        *(archive["spec"] for archive in archives),
    ], check=True)


def download_from_ubuntu(archives, directory):
    """Plain HTTP is enough: every byte is checked against Ubuntu's signed index afterwards."""
    ends = time.monotonic() + UBUNTU_ARCHIVE_SECONDS
    for archive in archives:
        remaining = int(ends - time.monotonic())
        if remaining < 1:
            raise subprocess.TimeoutExpired("curl", UBUNTU_ARCHIVE_SECONDS)
        subprocess.run([
            "curl", "--fail", "--silent", "--show-error", "--connect-timeout", "15",
            "--speed-limit", "102400", "--speed-time", "30", "--max-time", str(remaining),
            "--output", str(directory / archive["file"]), UBUNTU_ARCHIVE + archive["filename"],
        ], check=True)


def missing_files(directory, archives):
    missing = []
    for archive in archives:
        path = directory / archive["file"]
        if not path.is_file() or file_identity(path) != (archive["size"], archive["sha256"]):
            missing.append(archive["file"])
    return missing


def new_download_directory(cache_path):
    directory = Path(tempfile.mkdtemp(prefix=f"{cache_path.name}-download-", dir=cache_path.parent))
    directory.chmod(0o755)
    return directory


def download(archives, cache_path):
    """Each source writes into its own new directory beside `cache_path`.

    Returns the one that filled and the source that filled it.
    """
    # `apt-get download` runs as root, so what a failed one leaves may not be ours to delete.
    directory = new_download_directory(cache_path)
    mirror = "the APT mirror"
    if not archives:
        return directory, mirror
    try:
        download_from_mirror(archives, directory)
        return directory, mirror
    except subprocess.CalledProcessError as error:
        mirror_failure = MIRROR_FAILURES.get(error.returncode)
        if mirror_failure is None:
            raise
    print(f"The APT mirror failed: {mirror_failure}. Fetching from {UBUNTU_ARCHIVE}", flush=True)
    directory = new_download_directory(cache_path)
    try:
        download_from_ubuntu(archives, directory)
        return directory, f"{UBUNTU_ARCHIVE} after the APT mirror failed: {mirror_failure}"
    except subprocess.CalledProcessError as error:
        archive_failure = f"curl exited {error.returncode}"
    except subprocess.TimeoutExpired:
        archive_failure = f"exceeded {UBUNTU_ARCHIVE_SECONDS} s"
    raise ValueError(
        f"no source delivered the archives. APT mirror: {mirror_failure}. "
        f"{UBUNTU_ARCHIVE}: {archive_failure}; still missing: {', '.join(missing_files(directory, archives))}"
    )


def acquire(archives, cache_path, seed, cache_hit):
    if cache_hit and verified_archives(cache_path, archives):
        print("Using the verified guest archive cache")
        return cache_path

    print("No verified guest archive cache, downloading the APT candidates", flush=True)
    directory, source = download(archives, cache_path)
    if not verified_archives(directory, archives):
        expected = {archive["file"] for archive in archives}
        unexpected = sorted(path.name for path in directory.iterdir() if path.name not in expected)
        raise ValueError(
            f"The guest archives from {source} failed Ubuntu APT integrity verification; "
            f"not matching: {', '.join(missing_files(directory, archives) + unexpected)}"
        )
    if seed:
        # Only verified archives ever sit at the path the workflow saves.
        return directory.rename(cache_path)
    return directory


def manifest_path(runner_temp, archive_set):
    return runner_temp / f"guest-{archive_set}-archives.json"


def install(directory):
    """Runs as root inside the hosted installer, which passes on no runner variables."""
    # Every directory `acquire` returns sits beside its manifest.
    archives = json.loads(manifest_path(directory.parent, "tools").read_text(encoding="utf-8"))
    # APT compares only the size of a file already in its archive directory, so
    # this check of each name and SHA-256 is what vouches for the bytes.
    if not verified_archives(directory, archives) or missing_files(directory, archives):
        raise ValueError("The guest tool archives do not match the manifest")
    for archive in archives:
        shutil.copyfile(directory / archive["file"], APT_ARCHIVE_DIRECTORY / archive["file"])
    # A missing archive fails here instead of reaching the mirror.
    subprocess.run([*TOOL_INSTALL, "--no-download", *GUEST_TOOLS], check=True)


def outputs(**values):
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        for key, value in values.items():
            print(f"{key}={value}", file=output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("resolve", "acquire", "install"))
    parser.add_argument("--set", choices=("kernel", "tools"), default="kernel")
    parser.add_argument("--seed", action="store_true")
    parser.add_argument("--cache-hit", action="store_true")
    parser.add_argument("--directory", type=Path, help="the verified tool archives to install")
    args = parser.parse_args()

    if args.operation == "install":
        if args.directory is None or not args.directory.is_dir():
            raise ValueError("install needs the directory of verified tool archives")
        install(args.directory)
        return
    runner_temp = Path(os.environ["RUNNER_TEMP"])
    cache_path = runner_temp / f"guest-{args.set}-archives"
    manifest = manifest_path(runner_temp, args.set)
    if args.operation == "resolve":
        if args.set == "kernel":
            kernel, archives = resolve_archives()
            identity = {"kernel": kernel}
        else:
            archives = resolve_tools()
            identity = {}
        print("Selected trusted Ubuntu archives: " + ", ".join(archive["spec"] for archive in archives))
        manifest.write_text(json.dumps(archives, sort_keys=True), encoding="utf-8")
        fields = [{field: archive[field] for field in IDENTITY_FIELDS} for archive in archives]
        key = hashlib.sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()
        outputs(**identity, key=f"guest-{args.set}-debs-v1-{key}")
        return
    directory = acquire(json.loads(manifest.read_text(encoding="utf-8")), cache_path, args.seed, args.cache_hit)
    outputs(directory=directory)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from error
    except (KeyError, OSError, ValueError) as error:
        raise SystemExit(f"guest archives: {error}") from error
