"""Write the same recording manifest for raw and synchronised SyncRecord ZIPs."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path


def write_metadata(archive, pcm_paths, sample_rate, output_samples, shifts=None):
    settings = json.loads(os.environ.get("SYNCRECORD_ACOUSTICS", "[]"))
    if settings and len(settings) != len(pcm_paths):
        raise ValueError("Acoustic settings must match the PCM file count")

    recording_id = os.environ.get("SYNCRECORD_ID")
    temperature = float(os.environ.get("SYNCRECORD_TEMPERATURE_C", "20"))
    manifest = {
        "schemaVersion": 1,
        "recordingId": recording_id,
        "synchronised": shifts is not None,
        "temperatureC": temperature,
        "sampleRateHz": sample_rate,
        "pcmFormat": "signed 16-bit little-endian",
        "channelsPerFile": 1,
        "deviceCount": len(pcm_paths),
        "wavSamplesPerDevice": output_samples,
        "wavDurationSeconds": output_samples / sample_rate,
        "devices": [],
    }
    # Android app uses the room creator's epoch milliseconds as the recording ID.
    if recording_id and len(recording_id) == 13 and recording_id.isdecimal():
        started = datetime.fromtimestamp(int(recording_id) / 1000, tz=timezone.utc)
        manifest["recordingRequestedUtc"] = started.isoformat(timespec="milliseconds")
    if shifts is not None:
        manifest["detectionResults"] = "data.txt"
        manifest["referenceDevice"] = 1
        manifest["shiftConvention"] = "Positive pads the start with silence. Negative trims the start."

    for index, path in enumerate(map(Path, pcm_paths)):
        acoustic = (settings[index] or {}) if settings else {}
        samples = archive.getinfo(path.name).file_size // 2
        device = {
            "deviceNumber": index + 1,
            "separationMm": acoustic.get("separationMm", 32),
            "separationFallbackUsed": "separationMm" not in acoustic,
            "originalPcm": path.name,
            "originalSamples": samples,
            "originalDurationSeconds": samples / sample_rate,
            "wav": path.stem + (".wav" if shifts is None else "_sync.wav"),
        }
        if shifts is not None:
            device["synchronisedPcm"] = path.stem + "_sync.pcm"
            device["appliedShiftSamples"] = shifts[index]
        manifest["devices"].append(device)

    archive.writestr("metadata.json", json.dumps(manifest, indent=2, allow_nan=False) + "\n")
