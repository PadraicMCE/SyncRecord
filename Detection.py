"""SyncRecord detection and ranging, with targeted SBS recovery.


Run:    python Detection.py ROOM OUTPUT_PREFIX PCM1 PCM2 [PCM3 ...]
The template prbs1_template_delta.csv is read from the working directory.
PCM inputs must be mono, signed little-endian 16-bit, 48 kHz, in device order.
Success: complete JSON at OUTPUT_PREFIX_sync, exit 0.
Failure: explicit stderr message, nonzero exit; no active incomplete metadata.
An existing result is preserved under a unique .previous-* name before reruns.

Optional environment variables:
    SYNCRECORD_MAX_DISTANCE_MM: independently specified upper ranging bound.
    SYNCRECORD_DEBUG: set to 1 for full peak diagnostics and tracebacks.

The targeted fallback permits a 15-sample deviation in the final peak of one uniquely recoverable triplet; broader experimental validation is pending.
"""
import argparse
import csv
from itertools import combinations
import json
import os
from pathlib import Path
import sys
import tempfile
import traceback
import uuid

import numpy as np
from scipy import interpolate
from scipy.ndimage import median_filter

SPACING = 765
PEAK_TOLERANCE = 2
RECOVERY_TOLERANCE = 15
WINDOW_SIZE = 255
MASK_RADIUS = 755
SAMPLE_RATE = 48000
SOUND_SPEED = 343
DEFAULT_SM_DISTANCE_MM = 32
ACOUSTICS = json.loads(os.environ.get("SYNCRECORD_ACOUSTICS", "[]"))


def device_settings(index):
    """The server sends one entry per PCM argument, in the same order."""
    return (ACOUSTICS[index - 1] or {}) if index <= len(ACOUSTICS) else {}


# One room temperature for all PCM channels, normalized to 343 m/s at 20 C.
ROOM_TEMPERATURE_C = float(os.environ.get("SYNCRECORD_TEMPERATURE_C", "20"))
ROOM_SOUND_SPEED = SOUND_SPEED * ((ROOM_TEMPERATURE_C + 273.15) / 293.15) ** 0.5


def separation_mm(receiver):
    value = device_settings(receiver).get("separationMm", DEFAULT_SM_DISTANCE_MM)
    if type(value) not in (int, float) or not np.isfinite(value) or value < 0:
        raise DetectionError(f"Invalid microphone separation for recording {receiver}")
    return value


def self_lag(receiver):
    separation = separation_mm(receiver)
    return separation * 48 / ROOM_SOUND_SPEED



class DetectionError(RuntimeError):
    """Invalid input or incomplete acoustic detection."""

def findLocalMaxima(data):
    """
    Finds local maxima in a 1D data array where a point is a local maximum
    if it's strictly greater than both of its two preceding samples
    AND both of its two succeeding samples.
    Args:
        data (numpy.ndarray or list): The 1D data vector.
    """
    data = np.asarray(data) #NumPy array
    # At least 5 points for data[i-2] and data[i+2] to be valid
    if len(data) < 5:
        return []
    local_maxima_indices = []
    for i in range(2, len(data) - 2):
        if (data[i] > data[i - 1] and
            data[i] > data[i - 2] and
            data[i] > data[i + 1] and
            data[i] > data[i + 2]):
            local_maxima_indices.append(i)
    return local_maxima_indices

def find_first_major_peak_dynamic_threshold(fine_time, spline_fit):
    """
    Finds the first major peak in a signal (spline_fit) using a dynamic threshold.
    A major peak is a local maximum that exceeds a threshold,
    calculated as a rolling median of the signal plus 2 times its standard deviation.
    Args:
        fine_time (np.ndarray): 1D array of x-coordinates.
        spline_fit (np.ndarray): 1D array of y-values.
    """
    fine_time = np.asarray(fine_time)
    spline_fit = np.asarray(spline_fit)
    # Initialise return values for early exit
    first_major_peak = []
    threshold_values = np.array([]) # Default to empty NumPy array if no threshold
    # Find all local maxima
    peak_indices = findLocalMaxima(spline_fit)
    # Check if any local maxima were found or if signal is too short for threshold calculation
    if len(peak_indices) == 0 or len(spline_fit) < 3: 
        return first_major_peak, threshold_values
    # Get the values of the spline_fit at the identified peak_indices
    peak_values_at_maxima = spline_fit[peak_indices]
    # Dynamic threshold calculation
    # Calculate window size, ensuring it's an integer and at least 1.
    # If the window size is even, add 1 to make it odd for median_filter symmetry.
    window_size_raw = len(spline_fit) / 10
    window_size = int(np.round(window_size_raw))
    if window_size == 0:
        window_size = 1
    if window_size % 2 == 0:
        window_size += 1
    # Check if window_size is greater than length of signal
    if window_size > len(spline_fit):
        window_size = len(spline_fit) # Use full signal length as window
    # Calculate baseline using moving median
    baseline = median_filter(abs(spline_fit), size=window_size, mode='nearest')
    # Calculate threshold: baseline + 2 * standard deviation of the whole spline_fit
    global_std = np.std(spline_fit, ddof=1)
    threshold = baseline + 2 * global_std
    # Store the calculated threshold values
    threshold_values = threshold
    # Find the first peak exceeding the dynamic threshold
    # Create a boolean array where True means the peak value at that index
    major_peak_condition = (peak_values_at_maxima > threshold[peak_indices])
    # where the condition is True.
    major_peak_indices_in_peak_indices_array = np.where(major_peak_condition)[0]
    # Check if any major peaks were found
    if len(major_peak_indices_in_peak_indices_array) == 0:
        return first_major_peak, threshold_values # Return empty list
    # Get the index of the first major peak
    first_major_peak_relative_idx = major_peak_indices_in_peak_indices_array[0]
    # Get the actual position of this major peak in the original `spline_fit` and `fine_time` arrays
    first_major_peak_original_index = peak_indices[first_major_peak_relative_idx]
    # Extract the fineTime and splineFit values for this peak
    first_major_peak = [
        fine_time[first_major_peak_original_index],
        spline_fit[first_major_peak_original_index]
    ]
    return first_major_peak, threshold_values

def find_all_groups(corr_data, spacing=765, tolerance=10):
    """
    Finds all sets of three peaks spaced by 'spacing' samples.
    """
    # Find all local maxima
    all_peaks = findLocalMaxima(corr_data)
    # Dynamic threshold
    baseline = median_filter(corr_data, size=int((len(corr_data)/10)+1), mode='nearest')
    global_std = np.std(corr_data, ddof=1)
    threshold = baseline + 3.5 * global_std
    # Filter by a threshold
    discovered_peak_condition = (corr_data > threshold)
    major_peaks = np.where(discovered_peak_condition)[0]
    groups = []
    # Pattern match for the 3-peak sequence (p1, p2, p3)
    for p1 in major_peaks:
        # Target for second peak
        p2_target = p1 + spacing
        p2_matches = [p for p in major_peaks if abs(p - p2_target) <= tolerance]
        if p2_matches:
            for p2 in p2_matches:
                # Target for third peak
                p3_target = p2 + spacing
                p3_matches = [p for p in major_peaks if abs(p - p3_target) <= tolerance]
                if p3_matches:
                    for p3 in p3_matches:
                        # Triplet found and added to list.
                        groups.append((p1, p2, p3))
    return groups

def validate_and_correct_peak_groups(peak_indices, amplitudes, expected_spacing=765, tolerance=10, max_group_size=3):
    """
    Identifies chains of peaks and selects the subgroup of 3 with the highest 
    combined amplitude.
    """
    # Map each peak index to its corresponding amplitude
    amp_lookup = {idx: amp for idx, amp in zip(peak_indices, amplitudes)}
    # Sort the unique indices to ensure they get processed in order
    sorted_peaks = sorted(list(set(peak_indices)))
    valid_grps = []
    used_indices = set()
    i = 0
    while i < len(sorted_peaks):
        if sorted_peaks[i] in used_indices:
            i += 1
            continue   
        # Start a new potential group
        current_group = [sorted_peaks[i]]
        # Build the chain based on spacing
        for j in range(i + 1, len(sorted_peaks)):
            last_peak = current_group[-1]
            next_peak = sorted_peaks[j]
            if abs(next_peak - last_peak - expected_spacing) <= tolerance:
                current_group.append(next_peak)
            elif next_peak - last_peak > expected_spacing + tolerance:
                break
        # If the chain is long enough, find the best subgroup of 3
        if len(current_group) >= max_group_size:
            best_subgroup = []
            max_sum = -1.0 # Assuming amplitudes are positive
            # Slide the window (size 3) across the found chain
            for start in range(len(current_group) - max_group_size + 1):
                subgroup = current_group[start : start + max_group_size]
                # Sum the amplitudes using the lookup dictionary
                current_sum = sum(amp_lookup[p] for p in subgroup) 
                if current_sum > max_sum:
                    max_sum = current_sum
                    best_subgroup = subgroup
            valid_grps.append(tuple(best_subgroup))
            # Mark the entire chain as used to avoid overlapping groups
            used_indices.update(current_group)
        i += 1
    # Identify problematic peaks
    flattened_valid = [p for grp in valid_grps for p in grp]
    problematic_peaks = [p for p in sorted_peaks if p not in flattened_valid]
    return valid_grps, problematic_peaks

def revalidate_problematic_peaks(problematic_peaks, corr_data, valid_groups, window_size=500, spacing=765, tolerance=10):
    """
    Revalidates problematic peaks by checking windows around them for valid groups.
    """
    # Flatten valid groups to avoid duplicates
    valid_peak_positions_temp = [peak for group in valid_groups for peak in group]
    new_peaks = []
    for peak in problematic_peaks:
        # Extract window around the problematic peak
        start = max(0, peak - int(window_size / 2))
        end = min(len(corr_data), peak + int(window_size / 2))
        window = corr_data[start:end]
        if len(window) < 4:
            continue
        scale = np.max(np.abs(window))
        if not np.isfinite(scale) or scale == 0:
            continue
        window = window / scale
        # Interpolate the window
        x_coordinates = np.arange(len(window))
        num_points = (len(window) - 1) * 10 + 1
        fineSamples = np.linspace(0, len(window) - 1, num_points)
        f_cubic = interpolate.interp1d(x_coordinates, window, kind='cubic')
        interpolated_window = f_cubic(fineSamples)
        # Find the first major peak in the interpolated window
        first_major_peak = find_first_major_peak_dynamic_threshold(fineSamples, interpolated_window)
        if not first_major_peak[0]:
            continue  # Skip if no major peak is found
        major_peak_pos = int(start + first_major_peak[0][0])
        new_peaks.append(major_peak_pos)
    new_amplitudes = corr_data[new_peaks]
    valid_peaks, problem_peaks = validate_and_correct_peak_groups(
        new_peaks, new_amplitudes, expected_spacing=spacing, tolerance=tolerance, max_group_size=3
    )
    return valid_peaks

def find_additional_groups_near_valid_groups(corr_data, valid_groups, window_size=500, spacing=765, tolerance=1):
    """
    Searches for additional groups of peaks near valid groups.

    Args:
        corr_data (np.ndarray): The correlation data.
        valid_groups (list): List of valid peak groups (each group is a tuple of 3 peak indices).
        window_size (int): Size of the region to search around each valid group.
        spacing (int): Expected spacing between peaks in a group.
        tolerance (int): Allowed deviation from the expected spacing.

    Returns:
        list: List of additional groups found near valid groups.
    """
    valid_peak_groups = np.concatenate(valid_groups)
    #print(f"Valid groups in check: {valid_peak_groups}")
    additional_groups = []
    for i in valid_peak_groups:
        corr_data[max(0,i-64):min(len(corr_data),i+64)] = 0

    for group in valid_groups:
        # Find the start and end of the window around the group
        start = max(0, group[0] - window_size)
        end = min(len(corr_data), group[-1] + window_size)

        # Extract the correlation data in the window
        window_data = corr_data[start:end]

        # Find all groups in the window
        all_groups_in_window = find_all_groups(window_data, spacing=spacing, tolerance=tolerance)
        #print(f"found groups: {all_groups_in_window}")
        # Convert group indices back to original correlation indices
        for group_in_window in all_groups_in_window:
            adjusted_group = tuple(idx + start for idx in group_in_window)
            # Only add if not already in valid_groups
            if adjusted_group not in valid_groups:
                additional_groups.append(adjusted_group)

    return additional_groups

def recover_one_missing_triplet(initial_peaks, accepted_groups, expected_count,
                                spacing=765, strict_tolerance=2,
                                last_peak_tolerance=15):
    """Recover one uniquely identifiable missing group.

    Retain strict spacing for the first two maxima, which include the middle peak used in ranging.
    Permit a larger discrepancy in the last maximum only. Never replace accepted groups or invent peaks.
    """
    if len(accepted_groups) != expected_count - 1:
        return None
    used = {int(p) for group in accepted_groups for p in group}
    remaining = sorted({int(p) for p in initial_peaks} - used)
    candidates = []
    for a, b, c in combinations(remaining, 3):
        if abs(b-a-spacing) > strict_tolerance:
            continue
        if abs(c-b-spacing) > last_peak_tolerance:
            continue
        if any(not (c < min(g) or a > max(g)) for g in accepted_groups):
            continue
        candidates.append((a,b,c))
    return candidates[0] if len(candidates) == 1 else None


def log(message, debug=False):
    if not debug or os.environ.get("SYNCRECORD_DEBUG") == "1":
        print(message, flush=True)


def read_pcm(path):
    path = Path(path)
    size = path.stat().st_size
    if not size or size % 2:
        raise DetectionError(f"Empty or invalid 16-bit PCM file: {path}")
    samples = np.memmap(path, dtype="<i2", mode="r")
    if not np.any(samples):
        raise DetectionError(f"Silent PCM input: {path}")
    return samples


def read_template(path="prbs1_template_delta.csv"):
    with open(path, newline="") as f:
        data = np.array([float(row[0]) for row in csv.reader(f) if row], dtype=float)
    if len(data) < 4 or not np.isfinite(data).all() or not np.any(data):
        raise DetectionError("PRBS template is empty, silent or invalid")
    return data / np.max(np.abs(data))


def mask(corr, peak, radius=MASK_RADIUS):
    corr[max(0, peak-radius):min(len(corr), peak+radius)] = 0


def strongest_peaks(corr, count):
    work = corr.copy()
    peaks = []
    for _ in range(count):
        peak = int(np.argmax(work))
        if work[peak] <= 0:
            break
        peaks.append(peak)
        mask(work, peak)
    return np.array(sorted(peaks), dtype=int)


def detect_groups(corr, expected, recording):
    initial = strongest_peaks(corr, 3*expected)
    log(f"Recording {recording}: initial maxima {initial.tolist()}", debug=True)
    groups, problems = validate_and_correct_peak_groups(
        initial, corr[initial], expected_spacing=SPACING,
        tolerance=PEAK_TOLERANCE, max_group_size=3)
    if len(groups) < expected:
        remaining = corr.copy()
        for g in groups:
            for p in g:
                mask(remaining, p)
        # Match the original recovery order and tolerance.
        second_peaks = strongest_peaks(remaining, 3*expected)
        more, problems = validate_and_correct_peak_groups(
            second_peaks, corr[second_peaks], expected_spacing=SPACING,
            tolerance=3, max_group_size=3)
        groups.extend(more)
        if len(groups) < expected:
            more = revalidate_problematic_peaks(
                problems, corr.copy(), groups, window_size=WINDOW_SIZE,
                spacing=SPACING, tolerance=PEAK_TOLERANCE)
            groups.extend(more)
    groups.sort(key=lambda g: g[0])
    log(f"Recording {recording}: groups after standard recovery {groups}", debug=True)
    if groups:
        reflections = find_additional_groups_near_valid_groups(
            corr.copy(), groups, window_size=1000, spacing=SPACING, tolerance=2)
        if reflections:
            earliest = min(reflections, key=lambda g: g[0])
            closest = min(groups, key=lambda g: abs(g[1]-earliest[1]))
            if earliest[1] < closest[1]:
                groups = [earliest if g == closest else g for g in groups]
    recovered = recover_one_missing_triplet(
        initial, groups, expected, spacing=SPACING,
        strict_tolerance=PEAK_TOLERANCE, last_peak_tolerance=RECOVERY_TOLERANCE)
    if recovered is not None:
        groups.append(recovered)
        groups.sort(key=lambda g:g[0])
        log(f"Recording {recording}: fallback recovered {recovered}; "
            f"spacings {recovered[1]-recovered[0]}, {recovered[2]-recovered[1]}")
    if len(groups) != expected or any(len(g) != 3 for g in groups):
        raise DetectionError(
            f"Recording {recording}: expected {expected} SBS groups, got {len(groups)}")
    flat = [int(p) for g in groups for p in g]
    if any(b <= a for a,b in zip(flat,flat[1:])):
        raise DetectionError(f"Recording {recording}: SBS groups overlap or are out of order")
    log(f"Recording {recording}: final groups {groups}", debug=True)
    return groups, recovered is not None


def refine_peak(corr, center, receiver, emitter):
    half = WINDOW_SIZE // 2
    start, stop = int(center)-half, int(center)+half
    if start < 0 or stop > len(corr):
        raise DetectionError(f"Recording {receiver}, emitter {emitter}: peak window out of bounds")
    window = corr[start:stop]
    scale = np.max(np.abs(window))
    if not np.isfinite(scale) or scale == 0:
        raise DetectionError(f"Recording {receiver}, emitter {emitter}: invalid correlation window")
    window = window / scale
    x = np.arange(len(window))
    # Preserve the original self- and cross-emission interpolation grids.
    n = (len(window)-1)*10+1 if receiver == emitter else len(window)*10
    fine = np.linspace(0, len(window)-1, n)
    spline = interpolate.interp1d(x, window, kind="cubic")(fine)
    peak, _ = find_first_major_peak_dynamic_threshold(fine, spline)
    if not peak:
        raise DetectionError(f"Recording {receiver}, emitter {emitter}: no qualifying refined peak")
    return float(peak[0]+center-half-(self_lag(receiver) if receiver == emitter else 0))


def calculate_results(peaks, count, recovered, max_distance_mm=None):
    distances, lags, global_peaks, shifts = {}, {}, {}, {}
    local_peaks = {}
    for a,b in combinations(range(1,count+1),2):
        aa, ab, ba, bb = peaks[a,a], peaks[a,b], peaks[b,a], peaks[b,b]
        delta1, delta2 = abs(aa-ab), abs(ba-bb)
        lag = abs(delta1-delta2)
        distance = (lag/2)*(1/48)*ROOM_SOUND_SPEED
        if not np.isfinite(distance):
            raise DetectionError(f"Pair {a}-{b}: non-finite distance")
        if max_distance_mm is not None and distance > max_distance_mm:
            raise DetectionError(f"Pair {a}-{b}: {distance:.3f} mm exceeds configured range "
                                 f"{max_distance_mm:g} mm")
        distances[f"distance_{a}_{b}"] = distance
        lags[f"lag_{a}_{b}"] = lag
        for i,j,value in ((a,a,aa),(a,b,ab),(b,a,ba),(b,b,bb)):
            local_peaks[f"peak_{i}_{j}"] = value
        global_peaks.update({f"g_peak_{a}_{a}":aa,
                             f"g_peak_{b}_{a}":aa+lag/2,
                             f"g_peak_{a}_{b}":bb+lag/2,
                             f"g_peak_{b}_{b}":bb})
        shifts[f"shift_{a}_{b}"] = global_peaks[f"g_peak_{a}_{b}"]-ab
        shifts[f"shift_{b}_{a}"] = global_peaks[f"g_peak_{b}_{a}"]-ba
        log(f"Pair {a}-{b}: intervals {delta1:.3f}, {delta2:.3f}; "
            f"distance={distance:.3f} mm", debug=True)
    result = {**distances,**lags,**global_peaks,**local_peaks,**shifts}
    pairs = list(combinations(range(1,count+1),2))
    if len(distances) != len(pairs) or len(shifts) != 2*len(pairs):
        raise DetectionError("Incomplete pairwise results")
    if not all(np.isfinite(v) for v in result.values()):
        raise DetectionError("Non-finite ranging or synchronisation metadata")
    # Keep original flat numeric schema; recovery flags are additional.
    result.update({f"recovered_triplet_recording_{i}":True for i in recovered})
    return result


def detect(pcm_paths, template, max_distance_mm=None):
    count = len(pcm_paths)
    if count < 2:
        raise DetectionError("At least two recording files are required")
    if len({Path(p).resolve() for p in pcm_paths}) != count:
        raise DetectionError("Duplicate PCM input paths")
    peaks, recovered = {}, []
    for receiver,path in enumerate(pcm_paths,1):
        try:
            audio = read_pcm(path)
            if len(audio) < len(template):
                raise DetectionError("Recording shorter than PRBS template")
            # Use positive normalisation; float conversion avoids int16 abs overflow.
            # Correlation normalisation cancels this amplitude scaling.
            data = audio.astype(np.float64)
            if receiver == 1:
                data /= np.max(np.abs(data))
            corr = np.correlate(data, template)
            scale = np.max(np.abs(corr))
            if not np.isfinite(scale) or scale == 0:
                raise DetectionError("Invalid or zero cross-correlation")
            corr /= scale
            groups, used_recovery = detect_groups(corr, count, receiver)
            if used_recovery:
                recovered.append(receiver)
            for emitter, group in enumerate(groups,1):
                peaks[receiver,emitter] = refine_peak(corr, group[1], receiver, emitter)
        except Exception as exc:
            raise DetectionError(f"Recording {receiver} ({path}): {exc}") from exc
    return calculate_results(peaks, count, recovered, max_distance_mm)


def publish_json(path, data):
    path = Path(path)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent,
                                         prefix=path.name+".", suffix=".tmp",
                                         delete=False) as f:
            tmp = Path(f.name)
            json.dump(data, f, indent=4, allow_nan=False)
            f.write("\n")
        os.replace(tmp, path)
    finally:
        if tmp is not None and tmp.exists():
            tmp.unlink()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("room", help="Session identifier, retained for compatibility")
    parser.add_argument("output_prefix", help="Prefix for the _sync JSON file")
    parser.add_argument("pcm", nargs="+", help="Recording paths in device order")
    args = parser.parse_args(argv)
    output = Path(str(args.output_prefix)+"_sync")
    try:
        # Never leave stale metadata at the active filename on a failed rerun.
        # Preserve the previous file instead of deleting it.
        if output.exists():
            backup = output.with_name(output.name+".previous-"+uuid.uuid4().hex)
            os.replace(output, backup)
            log(f"Previous metadata preserved: {backup}")
        text = os.environ.get("SYNCRECORD_MAX_DISTANCE_MM")
        bound = float(text) if text else None
        if bound is not None and (not np.isfinite(bound) or bound <= 0):
            raise DetectionError("SYNCRECORD_MAX_DISTANCE_MM must be finite and positive")
        if len(args.pcm) < 2:
            raise DetectionError("At least two recordings are required")
        log(f"Expected devices: {len(args.pcm)}")
        if ACOUSTICS and len(ACOUSTICS) != len(args.pcm):
            raise DetectionError("Acoustic settings must match the PCM file count")
        log(f"[Acoustics] Room {args.room}: {ROOM_TEMPERATURE_C:g} C, {ROOM_SOUND_SPEED:.2f} m/s")
        for receiver, path in enumerate(args.pcm, 1):
            source = "device" if "separationMm" in device_settings(receiver) else "fallback"
            log(f"[Acoustics] {Path(path).name}: {separation_mm(receiver):g} mm ({source}), "
                f"self lag {self_lag(receiver):.4f} samples")
        result = detect(args.pcm, read_template(), bound)
        publish_json(output, result)
        log(f"Detection complete: {len(args.pcm)*(len(args.pcm)-1)//2} pairs; {output}")
        return 0
    except Exception as exc:
        print(f"Detection failed: {exc}", file=sys.stderr, flush=True)
        if os.environ.get("SYNCRECORD_DEBUG") == "1":
            traceback.print_exc()
        return 1


if __name__ == "__main__":
    sys.exit(main())
