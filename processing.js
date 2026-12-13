const fs = require('node:fs/promises');

const messages = {
    DETECTION_FAILED: 'Could not detect the synchronisation signals. Check the devices and retry.',
    MISSING_AUDIO: 'One or more devices did not provide usable audio. Check the microphones and retry.',
    INSUFFICIENT_DEVICES: 'At least two devices are required for synchronisation.',
    INVALID_SETTINGS: 'Check the microphone separation and room temperature.',
    SYNC_FAILED: 'Audio synchronisation failed. Please retry.',
    DOWNLOAD_FAILED: 'The recording could not be prepared for download.',
    DEVICE_DISCONNECTED: 'A device disconnected. Check the remaining devices before retrying.',
    ROOM_CLOSED: 'The room creator disconnected. Create or join a new room.',
    ROOM_BUSY: 'This room is busy. Please try again when recording and processing have finished.',
    FILE_WRITE_FAILED: 'The server could not save the recording. Check server storage.',
    PROCESSING_TIMEOUT: 'Processing timed out. Please retry.',
    RECORDING_TIMEOUT: 'A device did not respond. Check the devices and retry.'
};

function report(io, target, code, details = {}, error) {
    console.error('[SyncRecord]', code, target, details.timedate, error || '');
    io.to(target).emit('customError', {
        code, message: messages[code], timestamp: new Date().toISOString(), ...details
    });
}

function fail(io, recording, code, error) {
    if (!recording || recording.failed || recording.complete) return;
    recording.failed = true;
    clearTimeout(recording.deadline);
    recording.child?.kill('SIGKILL');
    report(io, recording.room, code, {
        fatal: true, room: recording.room, timedate: recording.timedate
    }, error);
}

// Treat stderr as diagnostics. Only a clean exit with a usable file is success.
function onPythonResult(shell, recording, output, failureCode, onFailure, onSuccess) {
    let settled = false;
    recording.child = shell.childProcess;
    const timeout = Number(process.env.SYNCRECORD_TIMEOUT_MS) || 300000;
    const timer = setTimeout(() => finish('PROCESSING_TIMEOUT', new Error('Python timeout')), timeout);

    function finish(code, error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 'PROCESSING_TIMEOUT') shell.childProcess.kill('SIGKILL');
        if (recording.child === shell.childProcess) recording.child = null;
        if (code || recording.failed) return onFailure(code || failureCode, error);
        onSuccess();
    }

    shell.on('error', error => finish(failureCode, error));
    shell.end(async (error, code, signal) => {
        if (settled) return;
        if (error || code !== 0 || signal) {
            finish(failureCode, error || new Error('Python exited: ' + (signal || code)));
            return;
        }
        try {
            const stat = await fs.stat(output);
            if (!stat.isFile() || !stat.size) throw new Error('Missing output: ' + output);
            if (failureCode === 'DETECTION_FAILED') {
                const result = JSON.parse(await fs.readFile(output, 'utf8'));
                if (!Number.isFinite(result.distance_1_2)) throw new Error('Invalid detection metadata');
            }
        } catch (error) {
            finish(failureCode === 'DETECTION_FAILED' ? failureCode : 'DOWNLOAD_FAILED', error);
            return;
        }
        finish();
    });
}

module.exports = { report, fail, onPythonResult };
