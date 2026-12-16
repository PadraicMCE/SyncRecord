/* ************************************
    Written by: Padraic McEvoy
    Last updated 13/12/2026
************************************ */
/* **********************************
**** Settings for cloud/local deployment ****
********************************** */
// Set to true for local deployment/testing
const local_deploy = true; // True: Local deploy; False: Cloud deploy.
// CLoud server URL for downloads
const Server_URL = 'syncrecord.eu';
// https:// does not need to be included here.


/* **********************************
**** Server code ****
********************************** */

//Using required packages
const path = require('path');
const os = require('os');
// For running remotely, use https
const https = require('https');
//const http = require('http');
const express = require('express');
const socketio = require('socket.io');
//Import PythonShell module.
const {PythonShell} = require('python-shell');
const { fail, report, onPythonResult } = require('./processing');
//Package to convert pcm to wav
const WaveFile = require('wavefile').WaveFile;
const multer = require('multer');
const buffers = {};	//Buffers for audio data

const roomProcessingPromises = Object.create(null);
// Map for masters of each array
const roomAcoustics = new Map();
const roomMaster = new Map();   // roomId -> socket.id of the master

const storage = multer.diskStorage({
	destination: function(req,file,cb) {
		cb(null, './tmp/');
	},
	filename: function(req,file,cb) {
		cb(null, file.originalname);
	}
}); 
let upload = multer({ storage: storage });

const fs = require('fs');
const { DH_UNABLE_TO_CHECK_GENERATOR } = require('constants');
const { deserialize } = require('v8');


const PORT = 3000 || process.env.PORT;

const app = express();
//Set static folder
app.use(express.static('public', { 'extensions': ['html', 'js'], 'content-type': 'application/javascript' }));
app.use('/build/', express.static(path.join(__dirname, 'node_modules/three/build')));
app.use('/jsm/', express.static(path.join(__dirname, 'node_modules/three/examples/jsm')));
app.use('/https/', express.static(path.join(__dirname, 'node_modules/https')));
// Make the 'tmp' directory publicly accessible for downloads
app.use('/downloads', express.static(path.join(__dirname, 'public/tmp')));

// For remote deployment ssl certificates:
if(!local_deploy)
{
	var https_options = {
		key: fs.readFileSync("./ssl/privkey.pem"),
		cert: fs.readFileSync("./ssl/cert.pem"),
		ca: fs.readFileSync("./ssl/fullchain.pem")
	}; 
	server = https.createServer(https_options, app);
}
if(local_deploy)
{
	// For local testing a self-signed ssl cert is used:
	var https_options = {
		key: fs.readFileSync("./ssl/openssl/SyncRecord_privkey.pem"),
		cert: fs.readFileSync("./ssl/openssl/SyncRecord_cert.pem")
	};
	server = https.createServer(https_options, app);
}

// Match the PCM argument order even if devices report their settings out of order.
function archiveEnvironment(recording, count) {
    const devices = Array.from({ length: count }, (_, i) => recording.acoustics.get(i + 1) ?? null);
    return {
        ...process.env,
        SYNCRECORD_ID: String(recording.timedate),
        SYNCRECORD_TEMPERATURE_C: String(recording.temperatureC),
        SYNCRECORD_ACOUSTICS: JSON.stringify(devices)
    };
}

const io = socketio(server);

io.on('connection', socket => {
    socket.emit('message', 'Welcome to server');

    // Keep settings scoped to the sending socket, including before room selection.
    socket.data.acoustics = { separationMm: 32, temperatureC: 20 };
    function updateAcoustics(data) {
        if (!data) return;
        const current = socket.data.acoustics;
        const { separationMm = current.separationMm, temperatureC = current.temperatureC } = data;
        if (!Number.isFinite(separationMm) || separationMm < 0 ||
            !Number.isFinite(temperatureC) || temperatureC <= -273.15) {
            report(io, socket.id, 'INVALID_SETTINGS', { fatal: false });
            return;
        }
        socket.data.acoustics = { separationMm, temperatureC };
        if (data.separationMm !== undefined) {
            console.log(`[Acoustics] Device ${socket.id} received and stored separation: ${separationMm} mm`);
        }
        const roomId = socket.data.masterRoom;
        if (roomMaster.get(roomId) === socket.id) {
            roomAcoustics.get(roomId).temperatureC = temperatureC;
            if (data.temperatureC !== undefined) {
                console.log(`[Acoustics] Room ${roomId} received and stored temperature: ${temperatureC} °C from ${socket.id}`);
            }
        } else if (data.temperatureC !== undefined) {
            console.log(`[Acoustics] Device ${socket.id} stored temperature preference: ${temperatureC} °C (room temperature unchanged)`);
        }
    }
    socket.on('acousticSettings', updateAcoustics);

	socket.on('disconnect', function(message) {
		console.log(`Socket ${socket.id} disconnected.`);
        const room = socket.data.room;
        const active = roomAcoustics.get(room)?.recording;
        if (room && roomMaster.get(room) === socket.id) {
            if (active) {
                active.failed = true;
                clearTimeout(active.deadline);
                active.child?.kill('SIGKILL');
            }
            report(io, room, 'ROOM_CLOSED', { fatal: true, room });
            io.in(room).socketsLeave(room);
        } else if (room && roomMaster.has(room)) {
            const ids = [...(io.sockets.adapter.rooms.get(room) || [])];
            ids.forEach((id, index) => io.to(id).emit('DevNumAssigned', index + 1));
            io.to(roomMaster.get(room)).emit('deviceIds', ids);
            fail(io, active, 'DEVICE_DISCONNECTED');
        }
		// Check if this socket was the master of any room
		// Iterate through roomMaster map to find matches
		for (const [roomId, masterId] of roomMaster.entries()) {
			if (masterId === socket.id) {
				console.log(`Master ${socket.id} left room ${roomId}. Triggering cleanup.`);
				// Remove the master entry from the map
				roomMaster.delete(roomId);
                roomAcoustics.delete(roomId);
				// Clean up buffers for all devices in this room
				if (buffers[roomId]) {
					console.log(`Clearing buffers for room ${roomId}...`);
					delete buffers[roomId];
				}
				// Clean up any pending processing promises
				if (roomProcessingPromises[roomId]) {
					console.log(`Cancelling pending processing for room ${roomId}...`);
					delete roomProcessingPromises[roomId];
				}
				// Delete the directory
				if (!local_deploy) {
					deleteRoomFolder(roomId);
				} else {
					console.log(`[Local Mode] Skipping folder deletion for room ${roomId}.`);
				}
			}
		}
		// Clean up buffers for this specific socket in any room (In case slave device disconnects)
		for (const roomId in buffers) {
			if (buffers[roomId] && buffers[roomId][socket.id]) {
				delete buffers[roomId][socket.id];
				console.log(`Cleaned up buffer for slave device ${socket.id} in room ${roomId}`);
			}
		}
	});

    socket.on('joinRoom', function(message)
	{
        const room = message.room;
        const active = roomAcoustics.get(room)?.recording;
        if (active && !active.failed && !active.complete) {
            return report(io, socket.id, 'ROOM_BUSY', { fatal: false, joinFailed: true });
        }
        socket.data.room = room;
		socket.join(room);
		var id = socket.id;
		console.log(id);
		io.to(room).emit('joinedRoom',{
			id: id
		});
		// Check is room exists. If not, set master.
		if (!roomMaster.has(room)) {
			// First client that ever joins this room becomes the master
			roomMaster.set(room, id);
            socket.data.masterRoom = room;
            roomAcoustics.set(room, { temperatureC: socket.data.acoustics.temperatureC });
            console.log(`[Acoustics] Room ${room} stored initial temperature: ${socket.data.acoustics.temperatureC} °C from ${id}`);
			console.log(`${id} is now the MASTER of room ${room}`);
		}
		//Initialise a new nested buffer for the room
		if(!buffers[room])
		{
			buffers[room] = {};
		}
		if(!buffers[room][id])
		{
			// Allocate 20MB per device stream. (Approx 3.5 minutes of audio at 48kHz 16-bit mono)
			// The audio stream is written directly to a file, so this shouldn't be needed.
			buffers[room][id] = Buffer.alloc(20 * 1024 * 1024); // 20MB buffer
		}
	});

	socket.on('assignDevice', function(message)
	{
		console.log(message.id);
		io.to(message.id).emit('DevNumAssigned',message.device);
        io.to(message.room).emit('Number of Devices',{
            device: message.device
        });
	});

	socket.on('deviceIds', function(message)
	{
		socket.to(message.room).emit('deviceIds',message.ids);
	});

	socket.on('Record', function(message)
	{
		io.to(message.room).emit('Record',{command: message.command, timedate: message.timedate});
	});

	socket.on('audioData', function(message)
	{
        const active = roomAcoustics.get(message?.room)?.recording;
        if (!active || active.failed || active.complete || active.timedate !== message.timedate ||
            !socket.rooms.has(message.room)) return;
        const file = path.join(__dirname, 'public', 'tmp', message.room,
            message.timedate + '_' + Number(message.device) + '.pcm');
        const write = writeToPcmFile(file, message.audioData, Number(message.totData))
            .catch(error => fail(io, active, 'FILE_WRITE_FAILED', error))
            .finally(() => active.writes.delete(write));
        active.writes.add(write);
	});

    socket.on('distanceRecord', message => {
        handleRecording(message).catch(error => {
            const active = roomAcoustics.get(message?.room)?.recording;
            if (active && active.timedate === message.timedate) fail(io, active, 'FILE_WRITE_FAILED', error);
            else console.error('Recording request failed', error);
        });
    });

    async function handleRecording(message)
	{
        const state = roomAcoustics.get(message?.room);
        if (!state || !socket.rooms.has(message.room)) return;
        const recording = state.recording;
        if (message.command !== 'Start' &&
            (!recording || recording.failed || recording.complete || recording.timedate !== message.timedate)) return;
        if (['Start', 'Stop', 'Sync', 'SyncAudio', 'download'].includes(message.command) &&
            roomMaster.get(message.room) !== socket.id) return;
        message.master = roomMaster.get(message.room);
        if (['Sync', 'SyncAudio', 'download'].includes(message.command)) {
            if (message.command === 'Sync' && recording.detectionRequested) return;
            if (message.command === 'download' && recording.packRequested) return;
            if (message.command === 'Sync') recording.detectionRequested = true;
            if (message.command === 'download') recording.packRequested = true;
            if (message.command !== 'SyncAudio' || roomProcessingPromises[message.room]) {
                clearTimeout(recording.deadline);
            }
            await Promise.all([...recording.writes]);
            if (recording.failed) return;
        }
		if(message.command == 'Started')
		{
            recording.started.add(socket.id);
            if (!recording.stopping && recording.started.size === io.sockets.adapter.rooms.get(message.room).size) {
                clearTimeout(recording.deadline);
                if (message.calibrating) {
                    recording.deadline = setTimeout(() => fail(io, recording, 'RECORDING_TIMEOUT'),
                        30000 + 10000 * recording.started.size);
                }
            }
			updateAcoustics(message);
			const deviceNumber = Number(message.devinarray);
            if (!recording.acoustics.has(deviceNumber)) {
                recording.acoustics.set(deviceNumber, { separationMm: socket.data.acoustics.separationMm });
            }
			console.log("Started received by: "+socket.id+"  with calibrating: "+message.calibrating)
			try{
				io.to(message.master).emit('distanceRecord',{
					timedate: message.timedate,
					command: message.command,
					device: message.device,
					devinarray: message.devinarray,
					room: message.room,
					master: message.master,
					calibrating: message.calibrating
				});
			} catch(error){
				//Add error handling. Send error message to room.
			}
			var name = message.timedate;
			var dev = message.devinarray;
			var time = message.localtime;
			fs.appendFile('./public/tmp/'+message.room+'/'+name,'startrecord '+dev+': '+time+'\r',
			function(err){
				if (err) fail(io, recording, 'FILE_WRITE_FAILED', err);
			});
			
		}
		else if(message.command == 'PRBSPlay')
		{
			console.log('Received "distanceRecord" with command: '+message.command+' from: '+socket.id + 'to:'+message.device);
			io.to(message.device).emit('distanceRecord',{
				timedate: message.timedate,
				command: message.command,
				device: message.device,
				room: message.room,
				master: message.master,
				calibrating: message.calibrating
			});
		}
		else if(message.command == 'PRBSReady')
		{
			io.to(message.room).emit('distanceRecord',{
				timedate: message.timedate,
				command: message.command,
				device: message.device,
				deviceNo: message.deviceNo,
				room: message.room,
				master: message.master
			});
		}
		else if(message.command == 'Ready')
		{
			console.log('startprbs '+message.deviceNo+' device '+message.devinarray+': '+message.localtime);
			//Relay to device to play PRBS
			io.to(message.device).emit('distanceRecord',{
				timedate: message.timedate,
				command: 'Ready',
				device: message.device,
				devinarray: message.devinarray,
				deviceNo: message.deviceNo,
				room: message.room,
				master: message.master
			});
			//Log local time of prbs being played
			fs.appendFile('./public/tmp/'+message.room+'/'+message.timedate,
			'startprbs '+message.deviceNo+' device '+message.devinarray+': '+message.localtime+'\r',
			function(err){
				if (err) fail(io, recording, 'FILE_WRITE_FAILED', err);
			});
		}
		else if(message.command == 'Finished')
		{
			console.log("Received "+message.command+" from "+message.devinarray+" sending to "+message.device)
			io.to(message.device).emit('distanceRecord',{
				timedate: message.timedate,
				command: 'Finished',
				device: message.device,
				devinarray: message.devinarray,
				deviceNo: message.deviceNo,
				localtime: message.localtime,
				room: message.room,
				master: message.master
			});
			console.log('stoppedprbs '+message.deviceNo+' device '+message.devinarray+': '+message.localtime);
			//Log local time of prbs being played
			fs.appendFile('./public/tmp/'+message.room+'/'+message.timedate,
			'stoppedprbs '+message.deviceNo+' device '+message.devinarray+': '+message.localtime+'\r',
			function(err){
				if (err) fail(io, recording, 'FILE_WRITE_FAILED', err);
			});
		}
		else if(message.command == 'Stop')
		{
            recording.stopping = true;
            clearTimeout(recording.deadline);
            recording.deadline = setTimeout(() => fail(io, recording, 'RECORDING_TIMEOUT'), 30000);
			console.log("Stop command recieved"+"  with calibrating: "+message.calibrating)
			io.to(message.room).emit('distanceRecord',{
				timedate: message.timedate,
				command: message.command,
				room: message.room,
				master: message.master,
				calibrating: message.calibrating
			});
		}
		else if(message.command == 'Start')
		{
			const settings = roomAcoustics.get(message.room);
            if (settings) {
                if (message.calibrating && io.sockets.adapter.rooms.get(message.room).size < 2) {
                    return report(io, socket.id, 'INSUFFICIENT_DEVICES', {
                        fatal: true, room: message.room, timedate: message.timedate
                    });
                }
                if (recording && !recording.failed && !recording.complete) {
                    return report(io, socket.id, 'ROOM_BUSY', { timedate: message.timedate, fatal: true });
                }
                delete roomProcessingPromises[message.room];
                settings.recording = { room: message.room, timedate: message.timedate,
                    temperatureC: settings.temperatureC, acoustics: new Map() };
            }
            const active = settings.recording;
            active.writes = new Set();
            active.started = new Set();
            active.deadline = setTimeout(() => fail(io, active, 'RECORDING_TIMEOUT'), 30000);
            const dir = path.join(__dirname, 'public', 'tmp', message.room);
            fs.promises.mkdir(dir, { recursive: true })
                .then(() => fs.promises.writeFile(path.join(dir, message.timedate),
                    'numberdevices ' + message.numDevices + '\r', { flag: 'wx' }))
                .then(() => {
                    if (!active.failed) io.to(message.room).emit('distanceRecord', {
                        timedate: message.timedate, command: 'Start', room: message.room,
                        master: message.master, calibrating: message.calibrating
                    });
                })
                .catch(error => fail(io, active, 'FILE_WRITE_FAILED', error));
        }
		else if(message.command == 'Stopped')
		{
			console.log("Stopped received by: "+socket.id+"  with calibrating: "+message.calibrating)
			//Log local time of prbs being played
			fs.appendFile('./public/tmp/'+message.room+'/'+message.timedate,
			'stoppedrecord '+message.devinarray+': '+message.localtime+'\r',
			function(err){
				if (err) fail(io, recording, 'FILE_WRITE_FAILED', err);
			});
			io.to(message.master).emit('distanceRecord',{
				timedate: message.timedate,
				command: 'Stopped',
				device: message.device,
				devinarray: message.devinarray,
				deviceNo: message.deviceNo,
				localtime: message.localtime,
				room: message.room,
				master: message.master,
				calibrating: message.calibrating
			});
		}
		else if(message.command == 'PRBSFinished')
		{
			console.log("PRBSFinished received by: "+socket.id+"  with calibrating: "+message.calibrating)
			io.to(message.room).emit('distanceRecord',{
				timedate: message.timedate,
				command: 'PRBSFinished',
				device: message.device,
				devinarray: message.devinarray,
				deviceNo: message.deviceNo,
				localtime: message.localtime,
				room: message.room,
				master: message.master,
				calibrating: message.calibrating
			});
		}
		else if(message.command == 'EndPRBS')
		{
			io.to(message.room).emit('distanceRecord',{
				timedate: message.timedate,
				command: 'EndPRBS',
				devinarray: message.devinarray,
				room: message.room,
				master: message.master
			});
		}
		else if(message.command == 'PRBSended')
		{
			fs.appendFile('./public/tmp/'+message.room+'/'+message.timedate,
			'endedPRBS '+message.devinarray+': '+message.localtime+'\r',
			function(err){
				if (err) fail(io, recording, 'FILE_WRITE_FAILED', err);
			});
			io.to(message.master).emit('distanceRecord',{
				timedate: message.timedate,
				command: 'LastPRBSCheck',
				devinarray: message.devinarray,
				room: message.room,
				master: message.master
			});
		}
		else if(message.command == 'Sync')
		{
            clearTimeout(recording.deadline);
			console.log("Received Sync Command");
			// Retrieve list of devices in the room
			const clientsInRoom = io.sockets.adapter.rooms.get(message.room);
			if (!clientsInRoom) return;

			const deviceList = Array.from(clientsInRoom);
    		const roomDir = path.join(__dirname, `./public/tmp/${message.room}`);

			// Audio stream snapshot paths to pass to Detection.py
    		const snapshotPaths = [];
			const settings = roomAcoustics.get(message.room);
            const temperatureC = settings?.recording && settings.recording.timedate === message.timedate
                ? settings.recording.temperatureC : (settings?.temperatureC ?? 20);
            const acousticsByDevice = recording.acoustics;
            const snapshotAcoustics = [];

			deviceList.forEach((deviceId, index) => {
				const devNum = index + 1;
				const sourceFile = path.join(roomDir, `${message.timedate}_${devNum}.pcm`);
				const snapshotFile = path.join(roomDir, `${message.timedate}_${devNum}_snapshot.pcm`);
				if (fs.existsSync(sourceFile)) {
					// Copy to same directory with a new suffix
                    try {
                        fs.copyFileSync(sourceFile, snapshotFile);
                    } catch (error) {
                        fail(io, recording, 'FILE_WRITE_FAILED', error);
                        return;
                    }
					snapshotPaths.push(snapshotFile);
					snapshotAcoustics.push(acousticsByDevice.get(devNum) || null);
				}
			});

			//Run python script to determine synchronisation of audio channels
            if (recording.failed) return;
            if (snapshotPaths.length !== deviceList.length) return fail(io, recording, 'MISSING_AUDIO');
			roomProcessingPromises[message.room] = new Promise((resolve, reject) => {
				let scriptArgs = [message.room, path.join(roomDir, message.timedate)];
				// Add the snapshot files as arguments for Python script
        		snapshotPaths.forEach(p => scriptArgs.push(p));
				
				let options = {
					mode: 'text',
					pythonOptions: ['-u'], // get print results in real-time
					args: scriptArgs,
					env: {
                        ...process.env,
                        SYNCRECORD_TEMPERATURE_C: String(temperatureC),
                        SYNCRECORD_ACOUSTICS: JSON.stringify(snapshotAcoustics)
                    }
				};
				// Create a new PythonShell instance
				let pyshell = new PythonShell('./Detection.py', options);
				// Capture messages from the Python script
				pyshell.on('message', function (message) {
					console.log('Python message:', message);
				});
				// Capture error messages from the Python script
				pyshell.on('stderr', function (stderrMessage) {
					console.error('Python stderr:', stderrMessage);

				});
				// Handle when the script finishes
                onPythonResult(pyshell, recording, scriptArgs[1] + '_sync', 'DETECTION_FAILED',
                    (code, error) => {
                        fail(io, recording, code, error);
                        reject(error || new Error(code));
                    }, () => {
                    if (message.calibrating == 1) {
                        recording.complete = true;
                        clearTimeout(recording.deadline);
                        if (!recording.stopping) {
                            io.to(message.room).emit('distanceRecord', {
                                timedate: message.timedate, command: 'Stop', room: message.room,
                                master: message.master, calibrating: 1
                            });
                        }
                    } else if (recording.stopping && !recording.syncRequested) {
                        recording.deadline = setTimeout(() => fail(io, recording, 'RECORDING_TIMEOUT'), 30000);
                    }
                    io.to(message.master).emit('distanceRecord', {
                        timedate: message.timedate, command: 'ReadyForSync', room: message.room,
                        master: message.master, calibrating: message.calibrating
                    });
					if(message.calibrating == 1)
					{
						// If localising mic array with no audio recording.
						if(!local_deploy)
						{	const zipFileName = `${message.timedate}_sync.zip`;
							const absoluteZipPath = path.join(__dirname, 'public','tmp',message.room,message.timedate+'_sync');
                            let attempts = 0;
                            const maxAttempts = 10;
                            const retryDelay = 500;
							// If cloud-hosted, send the download file.
							const checkFileAndSendLink = () => {
								fs.access(absoluteZipPath, fs.constants.F_OK, (err) => {
									if(!err) {
										// File exists, proceed to send the link
										const fileUrlPath = `${message.room}/${message.timedate}_sync`;
										const fullDownloadUrl = local_deploy
											? `https://${getLocalIpAddress()}:${PORT}/tmp/${fileUrlPath}`
											: `https://${Server_URL}:${PORT}/tmp/${fileUrlPath}`;
										console.log(`Sending 'DownloadReady' to master. URL: ${fullDownloadUrl}`);
										// --- SEND THE EVENT ---
										io.to(message.master).emit('DownloadReady', {
											timedate: `${message.timedate}_sync.json`, // Used as part of the filename on the client
											downloadLink: fullDownloadUrl, // The key the client expects
										});
										// Clean up the promise tracker
										delete roomProcessingPromises[message.room];
									} else if (attempts < maxAttempts) {
										// File doesn't exist yet, retry after a delay
										attempts++;
										console.log(`File not found, retrying... (Attempt ${attempts}/${maxAttempts})`);
										setTimeout(checkFileAndSendLink, retryDelay);
									} else {
										// Max attempts reached, file never appeared.
										console.error(`Gave up waiting for file: ${absoluteZipPath}. It never appeared.`);
										// --- NOTIFY THE CLIENT OF THE FAILURE ---
										report(io, message.master, 'DOWNLOAD_FAILED', {
                                        timedate: message.timedate, room: message.room, fatal: true
                                    });
										// Clean up the promise tracker
										delete roomProcessingPromises[message.room];
									}
								});
							}
							checkFileAndSendLink();
						}
						// If hosted locally, the file remains in the directory.
					}
					resolve();
					io.to(message.room).emit('distanceRecord',{
						timedate: message.timedate,
						command: message.command,
						room: message.room,
						master: message.master,
						calibrating: message.calibrating
					});
				});
            });
            // Attach immediately, even when SyncAudio has not arrived yet.
            roomProcessingPromises[message.room].catch(error => fail(io, recording, 'DETECTION_FAILED', error));
            if (recording.pendingSync) {
                recording.pendingSync();
                recording.pendingSync = null;
            }
		}
		else if(message.command == 'SyncAudio')
		{	
			console.log("Received SyncAudio Command");
			// Retrieve list of devices in the room
			const clientsInRoom = io.sockets.adapter.rooms.get(message.room);
			if (!clientsInRoom) return;

			const deviceList = Array.from(clientsInRoom);
    		const roomDir = path.join(__dirname, `./public/tmp/${message.room}`);
			
			//Run python script to synchronise audio channels
			const runSyncAudioScript = () => {
				var scriptArgs = [];
				scriptArgs.push(message.room)
				scriptArgs.push(path.join(__dirname, 'public', 'tmp', message.room, `${message.timedate}_sync`));
				for (let i = 1; i <= message.devices; i++)
				{
					const finalPcmFile = path.join(__dirname, 'public', 'tmp', message.room, `${message.timedate}_${i}.pcm`);
					scriptArgs.push(finalPcmFile);
				}
				let options = {
					mode: 'text',
					pythonOptions: ['-u'], // get print results in real-time
					args: scriptArgs,
                    env: archiveEnvironment(recording, scriptArgs.length - 2)
				};
				
				const pythonScript = 'SyncAudio.py';
				const pyshell = new PythonShell(pythonScript, options);
				// Capture messages from the Python script
				pyshell.on('message', function (message) {
					console.log('Python message:', message);
				});

				// Capture error messages from the Python script
				pyshell.on('stderr', function (stderrMessage) {
					console.error('Python stderr:', stderrMessage);
					
				});
                onPythonResult(pyshell, recording, scriptArgs[1] + '.zip', 'SYNC_FAILED',
                    (code, error) => fail(io, recording, code, error), () => {
                    recording.complete = true;
					console.log('Python script finished. Preparing download link.');
					//Absolute path of zip file to check existance
					const zipFileName = `${message.timedate}_sync.zip`;
					const absoluteZipPath = path.join(__dirname, 'public','tmp',message.room,zipFileName);
					// Verification loop to check if the zip file exists and had been released.
					let attempts = 0;
					const maxAttempts = 10;
					const retryDelay = 500; //ms
					const checkFileAndSendLink = () => {
						fs.access(absoluteZipPath, fs.constants.F_OK, (err) => {
							if(!err) {
								// File exists, proceed to send the link
								console.log(`File found on attempt ${attempts + 1}. Sending download link.`);
								const fileUrlPath = `${message.room}/${zipFileName}`;
								const fullDownloadUrl = local_deploy
									? `https://${getLocalIpAddress()}:${PORT}/tmp/${fileUrlPath}`
									: `https://${Server_URL}:${PORT}/tmp/${fileUrlPath}`;
								console.log(`Sending 'DownloadReady' to master. URL: ${fullDownloadUrl}`);
								// --- SEND THE EVENT ---
								io.to(message.master).emit('DownloadReady', {
									timedate: message.timedate, // Used as part of the filename on the client
									downloadLink: fullDownloadUrl, // The key the client expects
								});
								// Clean up the promise tracker
								delete roomProcessingPromises[message.room];
							} else if (attempts < maxAttempts) {
								// File doesn't exist yet, retry after a delay
								attempts++;
								console.log(`File not found, retrying... (Attempt ${attempts}/${maxAttempts})`);
								setTimeout(checkFileAndSendLink, retryDelay);
							} else {
								// Max attempts reached, file never appeared.
								console.error(`Gave up waiting for file: ${absoluteZipPath}. It never appeared.`);
								// --- NOTIFY THE CLIENT OF THE FAILURE ---
								report(io, message.master, 'DOWNLOAD_FAILED', {
                                        timedate: message.timedate, room: message.room, fatal: true
                                    });
								// Clean up the promise tracker
								delete roomProcessingPromises[message.room];
							}
						});
					}
					if(!local_deploy) // If clousd deployment, start client download process.
					{
						checkFileAndSendLink();
					}
					else //Local deployment, send a message.
					{
						io.to(message.master).emit('distanceRecord',{
							timedate: message.timedate,
							command: 'SyncFinished',
							devinarray: message.devinarray,
							room: message.room,
							master: message.master
						});
					}
				});
			};

			// Check if the sync process for the room is complete
            const afterDetection = () => {
                roomProcessingPromises[message.room].then(() => {
                    if (recording.failed) return;
                    try {
                        runSyncAudioScript();
                    } catch (error) {
                        fail(io, recording, 'SYNC_FAILED', error);
                    }
                }).catch(error => fail(io, recording, 'DETECTION_FAILED', error));
            };
            if (recording.syncRequested) return;
            recording.syncRequested = true;
            if (roomProcessingPromises[message.room]) afterDetection();
            else recording.pendingSync = afterDetection;
		}
		else if(message.command == 'download')
		{
			// Commands to send download links to master device
			console.log("Received download Command");
			// Retrieve list of devices in the room
			const clientsInRoom = io.sockets.adapter.rooms.get(message.room);
			if (!clientsInRoom) return;
			const deviceList = Array.from(clientsInRoom);
    		const roomDir = path.join(__dirname, `./public/tmp/${message.room}`);
			// Run python script to package audio streams without synchronisation
			const runPackAudioScript = () => {
				var scriptArgs = [];
				scriptArgs.push(message.room)
				scriptArgs.push(path.join(__dirname, 'public', 'tmp', message.room, `${message.timedate}`));
				for (let i = 1; i <= message.devices; i++)
				{
					const finalPcmFile = path.join(__dirname, 'public', 'tmp', message.room, `${message.timedate}_${i}.pcm`);
					scriptArgs.push(finalPcmFile);
				}
				let options = {
					mode: 'text',
					pythonOptions: ['-u'], // get print results in real-time
					args: scriptArgs,
                    env: archiveEnvironment(recording, scriptArgs.length - 2)
				};
				
				const pythonScript = 'PackAudio.py';
				const pyshell = new PythonShell(pythonScript, options);
				// Capture messages from the Python script
				pyshell.on('message', function (message) {
					console.log('Python message:', message);
				});

				// Capture error messages from the Python script
				pyshell.on('stderr', function (stderrMessage) {
					console.error('Python stderr:', stderrMessage);
				});

                onPythonResult(pyshell, recording, scriptArgs[1] + '.zip', 'DOWNLOAD_FAILED',
                    (code, error) => fail(io, recording, code, error), () => {
                    recording.complete = true;
					console.log('Python script finished. Preparing download link.');
					//Absolute path of zip file to check existance
					const zipFileName = `${message.timedate}.zip`;
					const absoluteZipPath = path.join(__dirname, 'public','tmp',message.room,zipFileName);
					// Verification loop to check if the zip file exists and had been released.
					let attempts = 0;
					const maxAttempts = 10;
					const retryDelay = 500; //ms
					const checkFileAndSendLink = () => {
						fs.access(absoluteZipPath, fs.constants.F_OK, (err) => {
							if(!err) {
								// File exists, proceed to send the link
								console.log(`File found on attempt ${attempts + 1}. Sending download link.`);
								const fileUrlPath = `${message.room}/${zipFileName}`;
								const fullDownloadUrl = local_deploy
									? `https://${getLocalIpAddress()}:${PORT}/tmp/${fileUrlPath}`
									: `https://${Server_URL}:${PORT}/tmp/${fileUrlPath}`;
								console.log(`Sending 'DownloadReady' to master. URL: ${fullDownloadUrl}`);
								// --- SEND THE EVENT ---
								io.to(message.master).emit('DownloadReady', {
									timedate: message.timedate, // Used as part of the filename on the client
									downloadLink: fullDownloadUrl, // The key the client expects
								});
								// Clean up the promise tracker
								delete roomProcessingPromises[message.room];
							} else if (attempts < maxAttempts) {
								// File doesn't exist yet, retry after a delay
								attempts++;
								console.log(`File not found, retrying... (Attempt ${attempts}/${maxAttempts})`);
								setTimeout(checkFileAndSendLink, retryDelay);
							} else {
								// Max attempts reached, file never appeared.
								console.error(`Gave up waiting for file: ${absoluteZipPath}. It never appeared.`);
								// --- NOTIFY THE CLIENT OF THE FAILURE ---
								report(io, message.master, 'DOWNLOAD_FAILED', {
                                        timedate: message.timedate, room: message.room, fatal: true
                                    });
								// Clean up the promise tracker
								delete roomProcessingPromises[message.room];
							}
						});
					}
					if(!local_deploy) // If clousd deployment, start client download process.
					{
						checkFileAndSendLink();
					}
					else //Local deployment, send a message.
					{
						io.to(message.master).emit('distanceRecord',{
							timedate: message.timedate,
							command: 'PackFinished',
							devinarray: message.devinarray,
							room: message.room,
							master: message.master
						});
					}
				});
			};
			runPackAudioScript();
		}
    }

    //Data for phones that support unprocessed audio data
	socket.on('audio_support', function(message)
	{
		console.log(`Device: ${message.device}`)
		console.log(`Manufacturer: ${message.manufacturer}`)
		console.log(`Unprocessed audio supported: ${message.audio_source_unprocessed_supported}`)
		fs.appendFile('./supported_devices',
			'Manufacturer: '+message.manufacturer+'\r'+'Device: '+message.device+'\r'+'Unprocessed audio supported: '+message.audio_source_unprocessed_supported+'\r-------------------------\r',
			function(err){
				if (err) console.error('Could not log audio support', err);
			});
	});
});


io.of("/").adapter.on("create-room", (room) => {
	console.log(`room ${room} was created`);
});
io.of("/").adapter.on("join-room", (room, id) => {
	console.log(`socket ${id} has joined room ${room}`);
});

function saveAudioToFile(session, filename, data) {
	const filePath = './public/tmp/'+session+'/'+filename+'.pcm';
	// Append the data to the file
	fs.appendFile(filePath, data, (err) => {
	  if (err) {
		console.error('Error saving audio:', err);
	  } else {
		
	  }
	});
  }
var positionStreamsMap ={};
// Function to create a writable stream to the audio file at a specified position
function createWriteStream(filepath, position) {
	return fs.createWriteStream(filepath, { flags: 'r+', start: position });
}
// Function to get or create a writable stream for a given position in audio file
function getOrCreateWriteStream(filepath, position) {
	if (!positionStreamsMap[position]) {
	  positionStreamsMap[position] = createWriteStream(filepath, position);
	}
	return positionStreamsMap[position];
}

// Event listener for errors on each stream
Object.values(positionStreamsMap).forEach((writeStream) => {
	writeStream.on('error', (err) => {
	  console.error(`Error writing to file:`, err);
	});
});

// Function to write data to the stream at a specified position
function writeDataToPosition(filepath, position, data) {
	const writeStream = getOrCreateWriteStream(filepath, position);
	writeStream.write(data, (err) => {
	  if (err) {
		console.error(`Error writing data to file:`, err);
	  } else {
		//console.log(`Data written successfully to position ${position}`);
	  }
	});
}

function writeFileAtPosition(filepath, data, position, callback)
{
	fs.open(filepath, 'r+', (err, fd) => {
		if (err) return callback(err);
		fs.write(fd, data, 0, data.length, position, (err) => {
			if (err) {
				fs.close(fd, () => callback(err));
			} else {
				fs.close(fd, callback);
			}
		})
	})
}

function insertDataAtPosition(buffer, data, position) 
{
	// Ensure the position is within the buffer's range
	/*
	if (position > buffer.length) {
	  position = buffer.length;
	}*/
	//buffer.set(data,position);
	buffer.splice(position, 0, data);
	// Add check buffer size not too large -> flush to file now and empty buffer.
	//Log local time of prbs being played

}

function flushBufferToFile(roomId, deviceId, datestamp, devnum, clear, callback) 
{
	const buffer = buffers[roomId][deviceId];
	console.log('Buffer size in function: '+buffers[roomId][deviceId].length);
	const data = Buffer.concat(buffer);
	var filePath = null;
	// Write the buffered data to a file
	if(clear == 0)
	{
		filePath = path.join(__dirname, `./public/tmp/${roomId}/${datestamp}_${devnum}_temp.pcm`);
	} else {
		filePath = path.join(__dirname, `./public/tmp/${roomId}/${datestamp}_${devnum}.pcm`);
	}
	fs.writeFile(filePath, data, (err) => {
	  	if (err) return callback(err);
	  	if(clear == 1)
		{
	  		buffers[roomId][deviceId] = []; // Clear the buffer after writing
		}
	  	callback(null);
	});
}

function getLocalIpAddress() {
	
	// Allow manual override via environment variable
    if (process.env.SERVER_IP) {
        return process.env.SERVER_IP;
    }
	
    const interfaces = os.networkInterfaces();

    // Virtual adapter name patterns (cross-platform)
    const virtualKeywords = [
        'virtualbox', 'vmware', 'vmnet', 'docker', 'vethernet',
        'wsl', 'hyper-v', 'vbox', 'virbr', 'bridge', 'br-',
        'tun', 'tap', 'utun', 'ppp', 'vnic', 'parallels'
    ];

    // Common virtual adapter IP ranges
    const virtualIpRanges = [
        '192.168.56.', '192.168.99.',   // VirtualBox
        '172.17.', '172.18.', '172.19.', '172.20.', // Docker
        '172.23.',                       // WSL
        '192.168.122.',                  // libvirt/KVM
        '10.0.2.',                       // VirtualBox NAT
    ];

    let bestCandidate = null;

    for (const name of Object.keys(interfaces)) {
        const nameLower = name.toLowerCase();
        const isVirtualByName = virtualKeywords.some(
            kw => nameLower.includes(kw)
        );

        for (const iface of interfaces[name]) {
            if (iface.family !== 'IPv4' || iface.internal) continue;

            const isVirtualByIp = virtualIpRanges.some(
                range => iface.address.startsWith(range)
            );
            const isVirtual = isVirtualByName || isVirtualByIp;

            if (!isVirtual) {
                // Found a physical adapter — return immediately
                return iface.address;
            }

            // Keep as fallback in case everything is virtual
            if (!bestCandidate) {
                bestCandidate = iface.address;
            }
        }
    }

    return bestCandidate || '0.0.0.0';
}

function deleteRoomFolder(roomId) {
    const folderPath = path.join(__dirname, 'public', 'tmp', roomId);
    fs.rm(folderPath, { recursive: true, force: true }, (err) => {
        if (err) {
            console.error(`Failed to delete folder ${folderPath}:`, err);
        } else {
            console.log(`Deleted folder for room ${roomId}`);
        }
    });
}

async function writeToPcmFile(filepath, audio, position) {
    const data = Buffer.from(audio, 'base64');
    if (!Number.isSafeInteger(position) || position < 0) throw new Error('Invalid PCM offset');
    const file = await fs.promises.open(filepath, fs.constants.O_RDWR | fs.constants.O_CREAT);
    try {
        const { bytesWritten } = await file.write(data, 0, data.length, position);
        if (bytesWritten !== data.length) throw new Error('Incomplete PCM write');
    } finally {
        await file.close();
    }
}

server.listen(PORT, () => {
    console.log(`Server running on port: ${PORT}`);
    if (local_deploy) {
        const localIp = getLocalIpAddress();
        console.log('----------------------------------------------------');
        console.log('Server is in LOCAL mode.');
        console.log(`Connect your Android client to: https://${localIp}:${PORT}`);
        console.log('----------------------------------------------------');
    } else {
		const localIp = getLocalIpAddress();
        console.log('----------------------------------------------------');
        console.log('Server is in REMOTE mode.');
        console.log(`Connect your Android client to: https://${Server_URL}:${PORT} or https://${localIp}:${PORT}`);
        console.log('----------------------------------------------------');
    }
});