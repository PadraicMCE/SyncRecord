# SyncRecord
*Ad hoc synchronised microphone arrays using Android smartphones*

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![DOI](https://zenodo.org/badge/676993331.svg)](https://doi.org/10.5281/zenodo.20383165)
[![F-Droid](https://img.shields.io/f-droid/v/app.mcevoy.syncrecordapp)](https://f-droid.org/packages/app.mcevoy.syncrecordapp)
[![GitHub release](https://img.shields.io/github/release/PadraicMCE/SyncRecord.svg)](https://github.com/PadraicMCE/SyncRecord/releases)

SyncRecord combines an Android client, a Node.js server and Python signal-processing routines to capture and initially time-align audio from a group of smartphones. The devices emit a known audible synchronisation bit sequence (SBS), derived from a pseudo-random binary sequence (PRBS), while recording the desired audio. Cross-correlation and two-way acoustic ranging estimate pairwise distances and relative recording offsets without an external timing reference.

The system supports distributed acoustic sensing, source-localisation research and offline multichannel audio processing. Pairwise distances can be used as input to a separate relative-position estimation method; they do not establish absolute positions or orientation.

## 1. Quick start

### Server (Docker)

For a local deployment on a trusted network:

1. Install [Docker](https://docs.docker.com/engine/install/) with Docker Compose.
2. Clone the repository. Include the Android submodule if you want to build or inspect the app source.

   ```bash
   git clone --recurse-submodules https://github.com/PadraicMCE/SyncRecord.git
   cd SyncRecord
   docker compose up -d --build
   docker compose logs -f node-app
   ```

3. Confirm that the server starts on port 3000. The supplied configuration uses HTTPS for both local and cloud modes. Local mode uses the demonstration certificate described in [Security and data handling](#8-security-and-data-handling).

To stop the server with Docker Compose:

```bash
docker compose down
```

To restart without rebuilding:

```bash
docker compose up -d
```

The supplied Compose file mounts the host's `./ssl` directory at `/app/ssl` read-only. The relative path is resolved from the Compose project directory. Make sure required certificates exist and are readable by the container's service user. The supplied Compose configuration does **not** mount the recording directory to the host: local recording files are inside the container. Copy them out before removing the container, or configure a writable data mount for `/app/public/tmp` (see Section 5).

### Android client

[<img src="https://f-droid.org/badge/get-it-on.png" alt="Get it on F-Droid" height="80">](https://f-droid.org/packages/app.mcevoy.syncrecordapp)

Install the app from [F-Droid](https://f-droid.org/packages/app.mcevoy.syncrecordapp/) or select a compatible APK from the [Android releases](https://github.com/PadraicMCE/SyncRecord_fdroid/releases). The Android source is maintained in [SyncRecord_fdroid](https://github.com/PadraicMCE/SyncRecord_fdroid) and referenced by the `Android` submodule in this repository. Use a matching client and server revision; the F-Droid listing can lag behind upstream releases.

The client requires **Android 10 (API 29) or later**, a microphone, speaker, network connectivity and support for `MediaRecorder.AudioSource.UNPROCESSED`. The app checks support for unprocessed audio and reports incompatibility. Physical validation to date used OnePlus 6 devices.

#### Configure the connection

1. Open the app and grant microphone access.
2. In the connection settings, enter the socket address, including the HTTPS scheme and port.
3. Select the connection type matching the server configuration.

| Deployment | Socket address |
|---|---|
| Local (trusted LAN) | `https://<your-PC-IP>:3000` |
| Cloud | `https://<your-domain>:3000` |

<img src="./images/SocketOptions.png" alt="Connection settings" width="20%"> <img src="./images/Cloud_Hosted.png" alt="Cloud connection settings" width="20%"> <img src="./images/Local_Hosted.png" alt="Local connection settings" width="20%">

The default cloud address in the app is `https://syncrecord.eu:3000`; availability of that service is not guaranteed. A local server requires the phones to reach the host over the LAN and the port to be allowed through the host firewall.

#### Configure acoustic settings

1. Open the options menu and select **Acoustic Settings** on each participating device.
2. Enter the microphone-to-speaker separation distance in millimetres for that device.
3. On the device that will create the array (the master), enter the ambient air temperature in degrees Celsius. This temperature applies to the whole array; joined slave devices configure their own separation only.
4. Select **OK** to save the settings before starting the recording session.

| Parameter | Units | Default | Scope |
|---|---|---:|---|
| Microphone-to-speaker separation | mm | 32 | Individual device |
| Ambient air temperature | °C | 20 | All devices; set by the master |

<img src="./images/AcousticOptions.png" alt="Acoustic settings menu" width="20%"> <img src="./images/Features_4_2.png" alt="Master device acoustic settings: separation and temperature" width="20%"> <img src="./images/Features_4_3.png" alt="Slave device acoustic settings: individual separation" width="20%">

Enter the physical separation between the speaker and microphone actually used by each phone. The 32 mm default corresponds to the OnePlus 6 test configuration; it is not a universal smartphone dimension. The separation is used to correct the self-emission propagation delay, while the temperature is used to estimate the propagation speed of sound (see Section 3).

The app saves these preferences locally. Use a measured room temperature and configure the devices before starting. The server associates the settings with the recording and passes them as input arguments to the Python processing scripts.

### Start a session

1. On the master device, select **Create Array**. This will generate a unique ID (UID) for the recording session.
2. On the other devices, select **Join Array** and enter that UID. Devices receive numerical identifiers.
3. Choose a mode on the master device:

   - **Synchronised Recording**: estimates pairwise distances and offsets, then continues audio capture until stopped.
   - **Localise Array Devices**: estimates pairwise distances only.
   - **Unsynchronised Recording**: records audio without the acoustic alignment procedure.

   <img src="./images/Slave_Join.png" alt="Join an array" width="20%"> <img src="./images/Slave_Screen.png" alt="Participant view" width="20%"> <img src="./images/Master_Screen.png" alt="Master recording modes" width="20%">

4. Keep devices stationary during acoustic ranging, maintain audible paths between devices, and wait for the synchronisation signals to complete - This is about 1 second after the last device has emitted it's audible SBS. In the two recording modes, stop the recording on the master device.
5. Retrieve the result. In cloud mode the app receives a temporary download link; in local mode inspect the server's `public/tmp/<UID>/` directory. When using Docker, this path is inside the container unless mounted.

If a device disconnects, a signal cannot be detected, a recording is missing, or processing times out, check the displayed error, correct the conditions and retry.

## 2. Features

- Multi-device 48 kHz mono signed 16-bit PCM capture using the Android AudioRecord API.
- Locally or remotely hosted HTTPS/Socket.IO server.
- Three operating modes, including unsynchronised recording without ranging.
- Acoustic ranging and initial sample alignment from the recorded SBS emissions.
- User-defined device-specific speaker-to-microphone separation and room-wide temperature.
- Failure reporting.
- Aligned mono WAV and PCM files, originals and recording metadata in ZIP archives.
- Open-source Kotlin, JavaScript and Python implementation (MIT License).

## 3. System architecture

| Component | Responsibility |
|---|---|
| Android app | Audio capture, SBS playback, room creation/joining, settings, streaming, user feedback |
| `server.js` | Socket.IO room coordination, PCM assembly, per-recording acoustic parameters, invocation of Python processes |
| `processing.js` | Structured errors, process timeout and exit/output checks |
| `Detection.py` | SBS correlation, peak detection/refinement, pairwise ranging and sample shifts |
| `SyncAudio.py` | Applies integer shifts relative to device 1, creates aligned outputs and ZIP |
| `PackAudio.py` | Packages original audio and equal-length WAV channels without temporal alignment |
| `recording_metadata.py` | Writes the JSON recording manifest for the raw and synchronised ZIPs |

Audio chunks include cumulative byte offsets so the server can place them at the corresponding file positions. This supports out-of-order assembly; it does not reconstruct missing audio samples.

The detector initially selects three candidate correlation peaks per expected SBS emission across the full cross-correlation (nine candidates for a three-device recording), suppressing neighbouring samples after each selection. Candidate peaks are grouped into triplets with nominal spacing of 765 samples. The middle peak of each group is refined locally using cubic interpolation and a dynamic threshold. If exactly one triplet is missing, the targeted fallback searches for a unique non-overlapping candidate whose one spacing differs by at most 15 samples and other spacing by at most two samples. Incomplete or ambiguous detection is rejected rather than silently accepting a reduced number of emitters.

The room temperature controls the speed-of-sound model:

```text
c(T) = 331.3 * sqrt(1+(T / 293.15))  m/s
self_lag_i = separationMm_i * 48 / c(T)  samples
```

The self-emission lag is subtracted from the corresponding refined self peak before pairwise ranging and shift calculation. The model assumes a uniform sound speed and does not compensate for humidity, spatial temperature gradients, or differing directional speaker-to-microphone paths. Its distance is an acoustic estimate (approximately the mean of the two reciprocal cross-device path lengths), not a direct measurement of a particular geometrical point.

## 4. Installation from source

### Requirements and dependency versions

| Component | Configuration in the source |
|---|---|
| Android runtime | API 29+; unprocessed audio support |
| Android compile/target SDK | 34 |
| Kotlin | 1.9.0 |
| Android Gradle Plugin / wrapper | 8.2.0 / 8.5 |
| JDK | 17 for the Android build |
| Node.js | Dockerfile uses Node 20; Express 5 requires Node 18 or later. |
| Python | Python 3; Python 3.12 used for development checks. |
| Python packages | NumPy, SciPy, pandas, matplotlib (see `requirements.txt`) |

Node dependencies are specified in `package.json`: Express ^5.1.0, Socket.IO ^4.8.1, python-shell ^5.0.0, multer ^2.0.1 and wavefile ^11.0.0. The Android app uses Socket.IO client 2.0.0, OkHttp 4.11.0, AndroidX (core-ktx 1.13.1, AppCompat 1.6.1, Activity 1.8.0, ConstraintLayout 2.1.4 and RecyclerView 1.3.2) and Material 1.12.0. The version catalog is in `Android/gradle/libs.versions.toml`.

### Manual server installation

From the repository root:

```bash
npm ci
python -m pip install -r requirements.txt
node server.js
```


### Android build

```bash
git submodule update --init --recursive
```

Open `Android/` in Android Studio (or clone the stand-alone Android repository). For a debug build, use the Gradle wrapper in that project:

```bash
./gradlew assembleDebug
```

On Windows use `gradlew.bat assembleDebug`.

## 5. Deployment and output locations

### Local mode

In `server.js`, the supplied setting is `local_deploy = true`. The server reads:

- `ssl/openssl/SyncRecord_cert.pem` (public certificate)
- `ssl/openssl/SyncRecord_privkey.pem` (deliberately shared demonstration key; **trusted local networks only**)

See Section 8 for the limitations of this configuration.

Local output is retained at `public/tmp/<UID>/`. For Docker, copy the desired room from the running container before removing it, for example:

```bash
docker cp comm-server:/app/public/tmp/ABCD ./ABCD
```

For persistent host-side storage, add an appropriate bind mount or Docker volume for `/app/public/tmp`, with write permission. Do not mount that directory read-only.

### Cloud mode

Set `local_deploy = false` and configure `Server_URL` in `server.js`. Supply the deployment's own certificates at the paths used by the server: `ssl/privkey.pem`, `ssl/cert.pem` and `ssl/fullchain.pem`. Use a valid certificate for the configured hostname and ensure proper chain delivery.

Rebuild after changes to the deployment configuration. Cloud downloads use the configured hostname and port.

### Output formats

| Mode | Output |
|---|---|
| Localise Array Devices | Detection JSON (`<recording>_sync.JSON`) |
| Synchronised Recording | `<recording>_sync.zip` |
| Unsynchronised Recording | `<recording>.zip` |

A synchronised ZIP contains, for each device, original PCM, aligned `_sync.pcm` and `_sync.wav`, plus `data.txt` (detection results) and `metadata.json` (recording manifest). The unsynchronised ZIP contains original PCM and unaligned WAV per device, plus `metadata.json`.

`SyncAudio.py` rounds the estimated offsets to whole samples, leaves the reference device's start unchanged, prepends silence for positive shifts, trims the beginning for negative shifts and leaves a zero-shift channel unchanged. It pads the ends of the aligned channels to the greatest resulting length. All WAV channels are mono, 48 kHz, signed 16-bit PCM. The raw recordings are preserved. In unsynchronised mode WAVs are end-padded to equal length, but no start alignment is applied.

The manifest records the recording identifier (when supplied), sampling format, temperature, device separation values, original and exported sample counts/durations, per-device file names and, for synchronised recordings, the reference device and applied integer shift. A 13-digit epoch-millisecond recording identifier also yields a UTC request timestamp; this is **not** an independent measurement of the audio start time.

## 6. Offline processing and reproducible checks

The repository includes six example recording sessions in `public/test_data/`, obtained during the experimental validation of SyncRecord using three OnePlus 6 smartphones. Each session contains original PCM recordings and corresponding photogrammetric reference distances.

These six sessions are examples from the experimental recordings, not the complete 399-session validation dataset. They allow users to reproduce acoustic detection, distance estimation and audio synchronisation without requiring multiple Android devices or a running server. Original live-device software testing was conducted manually; the numerical validation is summarised in Section 7.

### Acoustic settings for offline processing

From the repository root, install the Python dependencies if needed:

```bash
python -m pip install -r requirements.txt
```

By default, the scripts use 20 °C and 32 mm per device. To reproduce the acoustic settings used in the paper's validation, set the temperature to 22.18 °C and use the following array of device separations. Select the commands for your operating system and run both processing scripts from the same terminal.

**Linux / WSL (Bash):**

```bash
export SYNCRECORD_TEMPERATURE_C=22.18
export SYNCRECORD_ACOUSTICS='[{"separationMm":32},{"separationMm":32},{"separationMm":32}]'
```

**Windows Command Prompt (cmd.exe):**

```bat
set "SYNCRECORD_TEMPERATURE_C=22.18"
set "SYNCRECORD_ACOUSTICS=[{"separationMm":32},{"separationMm":32},{"separationMm":32}]"
```

**Windows PowerShell:**

```powershell
$env:SYNCRECORD_TEMPERATURE_C = '22.18'
$env:SYNCRECORD_ACOUSTICS = '[{"separationMm":32},{"separationMm":32},{"separationMm":32}]'
```

The JSON array must match the number and order of PCM arguments. Users processing their own recordings should substitute their measured room temperature and device-specific separation values. Use the same values for detection and archive generation.

### Run detection and alignment

Run these commands from the root of `SyncRecord`, where the supplied correlation template (`prbs1_template_delta.csv`) is located. PCM arguments must be in device order; devices are renumbered 1, 2, 3 in that argument order even if filename suffixes are 2, 3, 4.

First run detection to generate the `_sync` metadata file:

```bash
python Detection.py example public/test_data/1751379318 public/test_data/1751379318_2.pcm public/test_data/1751379318_3.pcm public/test_data/1751379318_4.pcm
```

Detection should report successful completion with three pairs, produce finite distance and shift values in `public/test_data/1751379318_sync` and exit with status zero. Do not proceed to alignment if detection fails.

For comparison, the 22.18 °C validation run (32 mm per device) produced the following distances for this session, rounded to two decimal places. These are comparison values from the validation run, not exact-equality assertions.

| Device pair (argument order) | Reference distance (mm) | Estimated distance (mm) |
|---|---:|---:|
| 1–2 | 1338.24 | 1329.97 |
| 1–3 | 1244.68 | 1235.66 |
| 2–3 | 1149.27 | 1133.45 |

After successful detection, run the alignment script with the generated metadata file and the same PCM files:

```bash
python SyncAudio.py example public/test_data/1751379318_sync public/test_data/1751379318_2.pcm public/test_data/1751379318_3.pcm public/test_data/1751379318_4.pcm
```

SyncAudio should report the three applied integer shifts, the common sample count and the archive path (`public/test_data/1751379318_sync.zip`). Inspect the ZIP for 11 entries: three original PCM files, three aligned PCM files, three aligned WAV files, `data.txt` and `metadata.json`. The aligned WAV files should all be mono, 48 kHz, signed 16-bit and have equal sample counts.

These commands create generated files beside the input recordings; the original PCM files remain unchanged. Use a working copy of the example files if you want to keep the repository's example directory free of generated outputs.

An independently justified upper range bound can be specified with `SYNCRECORD_MAX_DISTANCE_MM`. Set `SYNCRECORD_DEBUG=1` for diagnostic peak details. Failure returns a non-zero status; do not use a previous result when a new detection has failed. The detector moves any existing active output to a separately named backup before attempting a new run.

For unaligned WAV export, run:

```bash
python PackAudio.py ROOM OUTPUT_PREFIX PCM1 PCM2 PCM3
```

## 7. Validation and limitations

Experimental validation was conducted using 399 recording sessions, each involving three OnePlus 6 smartphones in an approximately 75 m² laboratory. The laboratory was largely empty, with low background noise primarily from HVAC.

The analysis used a microphone-to-speaker separation of 32 mm for each device and a common room temperature setting of 22.18 °C, corresponding to an estimated speed of sound of 344.27 m/s.

Of the 399 sessions, 369 (92.48%) were successfully processed. The remaining 30 (7.52%) did not yield complete SBS detections and were excluded from the error statistics, but are included in the detection success rate. In 21 sessions the first reported failure was incomplete SBS grouping; in nine sessions it was failure to identify a qualifying refined correlation peak. These diagnostics do not establish the underlying acoustic cause.

### Distance estimation

A total of 1,107 pairwise distance estimates were compared against photogrammetric reference distances.

| Distance statistic | Value |
|---|---:|
| Reference distance range | 168.29–1612.89 mm |
| Mean signed error (estimate − reference) | −4.12 mm |
| Standard deviation of signed error | 14.79 mm |
| Mean absolute error (MAE) | 12.02 mm |
| Root mean square error (RMSE) | 15.34 mm |
| Maximum absolute error | 39.51 mm |

### Temporal synchronisation

Geometry-assisted validation compared the estimated offset for each device pair with an offset inferred from the arrival lags of the third device's SBS emission, which was not used in that pair's offset estimation. The differential acoustic propagation delays were calculated from the photogrammetric speaker and microphone positions using the same sound-speed model.

Across 1,107 direct-pair comparisons, the following timing residuals were obtained:

| Timing statistic | Time (µs) | Samples at 48 kHz |
|---|---:|---:|
| Mean absolute residual | 43.58 | 2.09 |
| Median absolute residual | 40.89 | 1.96 |
| RMSE | 54.79 | 2.63 |
| 95th percentile absolute residual | 100.47 | 4.82 |
| Maximum absolute residual | 236.96 | 11.37 |

To assess the expected residual after audio alignment, the estimated offsets were rounded to integer samples relative to device 1, consistent with the implemented alignment procedure. Across 738 held-out comparisons for the two reference-device pairs:

| Timing statistic | Time (µs) | Samples at 48 kHz |
|---|---:|---:|
| Mean absolute residual | 43.81 | 2.10 |
| RMSE | 56.20 | 2.70 |
| Maximum absolute residual | 246.18 | 11.82 |

### Limitations

- No independent electronic timing reference was available. The timing comparisons use the same recorded audio and correlation method and assess initial acoustic timing consistency with the measured geometry, not independent absolute timing accuracy or long-term clock stability.
- Photogrammetric measurements are used for validation only. Known device positions are not required during normal operation.
- Distance and timing error statistics are conditional on successful detection; comparisons within a session are not statistically independent.
- Alignment is estimated once near the start of the recording. No continuous sampling-clock drift correction or fractional-delay resampling is implemented.
- Experimental validation was limited to OnePlus 6 smartphones under the tested indoor conditions. Configurable acoustic settings facilitate use with other hardware and environments but do not establish equivalent performance.
- Acoustic propagation conditions, device orientation, ambient noise, reverberation and the accuracy of the configured acoustic parameters may affect performance.
- Pairwise distance estimates do not establish absolute device locations or orientations.

## 8. Security and data handling

- **Transport encryption:** The Android client and server communicate using TLS. This is client-to-server transport encryption; server-side processing requires access to the audio.
- **Default local demonstration certificate:** The public certificate is embedded in the Android application, and its matching private key is deliberately distributed with the local server source for ease of setup. Anyone possessing that publicised private key may impersonate a local server; the default certificate therefore provides no unique server authentication. Use only a trusted, controlled LAN and do not expose this deployment to untrusted networks.
- **Custom local certificates:** Generate an individual certificate/key pair, replace the server certificate and private key, replace the public certificate in the Android source (`app/src/main/res/raw/cert.pem`), and rebuild the client. Cloud mode uses a separately provisioned certificate.
- **Storage:** Cloud mode is designed to remove room files when its master disconnects. This is not a guarantee of immediate deletion on download or in the event of crashes, backup retention or unsuccessful cleanup. Local mode retains files. The server operator is responsible for controlling access, retention and housekeeping.
- **Access control and privacy:** The room code is not an authentication mechanism. The server exposes temporary download paths; it does not provide individual user accounts or an authentication layer for these files.

## 9. Contributing and support

Contributions are welcome. Fork the relevant repository, create a feature branch, make a focused change with appropriate verification and documentation, and submit a pull request. For application issues see [SyncRecord_fdroid/issues](https://github.com/PadraicMCE/SyncRecord_fdroid/issues); for the server and signal processing see [SyncRecord/issues](https://github.com/PadraicMCE/SyncRecord/issues).

Include device model(s), Android version, client and server revision, deployment mode, steps to reproduce, acoustic settings and relevant error messages. Do not include confidential recordings or identifiable data without permission.

## 10. Citation and licence

Use [CITATION.cff](CITATION.cff) for citation metadata and cite the version-specific Zenodo DOI associated with the software release used. The existing [Zenodo concept DOI](https://doi.org/10.5281/zenodo.20383165) links the series of archived versions; it is not a substitute for identifying an exact archived revision.

The software is released under the [MIT License](LICENSE).
