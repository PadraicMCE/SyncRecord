"""Align 48 kHz, signed 16-bit mono PCM recordings to device 1.

Run: python SyncAudio.py ROOM METADATA PCM1 PCM2 ...
Metadata keys shift_i_j mean the correction to device i on device j's timebase, in samples. 
Positive corrections prepend zeros; negative corrections remove samples from the beginning. 
Fractional shifts are rounded to the nearest integer. 
No clock drift correction implemented.
"""
import argparse
import json
import math
from pathlib import Path
import sys
import tempfile
import zipfile

import numpy as np
from scipy.io import wavfile

from recording_metadata import write_metadata

SAMPLE_RATE = 48000
PCM_DTYPE = np.dtype("<i2")


def load_metadata(path):
    """Read a JSON object, or legacy concatenated flat JSON objects."""
    content = Path(path).read_text(encoding="utf-8").strip()
    decoder = json.JSONDecoder()
    merged = {}
    while content:
        obj, end = decoder.raw_decode(content)
        if not isinstance(obj, dict):
            raise ValueError("Synchronisation metadata must contain JSON objects")
        merged.update(obj)
        content = content[end:].lstrip()
    if not merged:
        raise ValueError("Synchronisation metadata is empty")
    return merged


def read_pcm(path):
    path = Path(path)
    size = path.stat().st_size
    if size == 0 or size % PCM_DTYPE.itemsize:
        raise ValueError(f"Empty or invalid 16-bit PCM file: {path}")
    return np.memmap(path, dtype=PCM_DTYPE, mode="r")


def get_shift(metadata, device, reference=1):
    if device == reference:
        return 0
    key = f"shift_{device}_{reference}"
    value = metadata[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{key} must be a numeric sample offset")
    if not math.isfinite(value):
        raise ValueError(f"{key} must be finite")
    return round(value)


def align_audio(recordings, metadata):
    """Return int16 channels with a common length, and applied shifts."""
    if len(recordings) < 2:
        raise ValueError("At least two recordings are required")
    aligned = []
    shifts = []
    for device, raw in enumerate(recordings, 1):
        if raw.ndim != 1 or raw.dtype != PCM_DTYPE or len(raw) == 0:
            raise ValueError(f"Device {device}: expected non-empty mono int16 PCM")
        shift = get_shift(metadata, device)
        shifts.append(shift)
        if shift > 0:
            aligned.append(np.pad(raw, (shift, 0), mode="constant"))
        elif shift < 0:
            if -shift >= len(raw):
                raise ValueError(f"Device {device}: shift removes entire recording")
            aligned.append(raw[-shift:])
        else:
            aligned.append(raw)
    max_length = max(map(len, aligned))
    aligned = [
        np.pad(channel, (0, max_length - len(channel)), mode="constant")
        for channel in aligned
    ]
    return aligned, shifts


def process(metadata_path, pcm_paths):
    metadata_path = Path(metadata_path)
    pcm_paths = [Path(p) for p in pcm_paths]
    if len({p.stem for p in pcm_paths}) != len(pcm_paths):
        raise ValueError("PCM file basenames must be unique within the archive")
    metadata = load_metadata(metadata_path)
    recordings = [read_pcm(p) for p in pcm_paths]
    aligned, shifts = align_audio(recordings, metadata)
    archive_path = Path(str(metadata_path) + ".zip")
    # Write and validate the channels before publishing the archive.
    outputs = []
    for path, channel in zip(pcm_paths, aligned):
        wav_path = path.with_name(path.stem + "_sync.wav")
        pcm_path = path.with_name(path.stem + "_sync.pcm")
        wavfile.write(wav_path, SAMPLE_RATE, channel)
        channel.astype(PCM_DTYPE, copy=False).tofile(pcm_path)
        outputs.append((path, wav_path, pcm_path))
    # Publish only a complete ZIP.
    tmp_path = None
    try:
        with tempfile.NamedTemporaryFile(dir=archive_path.parent,
                                         suffix=".zip.tmp", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        with zipfile.ZipFile(tmp_path, "w") as archive:
            for original, wav_path, pcm_path in outputs:
                for path in (wav_path, original, pcm_path):
                    archive.write(path, path.name)
            archive.write(metadata_path, "data.txt")
            write_metadata(archive, pcm_paths, SAMPLE_RATE, len(aligned[0]), shifts)
        tmp_path.replace(archive_path)
    finally:
        if tmp_path is not None and tmp_path.exists():
            tmp_path.unlink()
    print(f"Synchronised {len(aligned)} channels at {SAMPLE_RATE} Hz; "
          f"{len(aligned[0])} samples/channel; applied shifts {shifts}")
    print(f"Archive: {archive_path}")
    return archive_path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("room", help="Session identifier (retained for compatibility)")
    parser.add_argument("metadata", help="Detection.py output file")
    parser.add_argument("pcm", nargs="+", help="PCM files in ascending device order")
    args = parser.parse_args()
    try:
        process(args.metadata, args.pcm)
    except (OSError, ValueError, KeyError) as exc:
        print(f"Synchronisation failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
