// Optional installed tools. No shell, URLs, filenames, inherited FFREPORT or raw diagnostic text.
import { spawn } from "node:child_process";
import path from "node:path";
import { searchScopeRoots, systemToolPath } from "./system-tool-path.mjs";

const FORMATS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,wav,ogg,flac,mp3,avi,aac";
const INPUT = ["-v", "error", "-protocol_whitelist", "fd", "-format_whitelist", FORMATS, "-fd", "0"];
const FIELDS = "format=start_time,duration:stream=index,codec_type,sample_rate,channels,width,height,avg_frame_rate,start_time,duration:stream_disposition=attached_pic:stream_side_data=rotation";
const PROBE = [...INPUT, "-show_entries", FIELDS, "-of", "json", "-i", "fd:"];
const PROBE_BYTES = 256 * 1024;
export const OUTPUT_HZ = 16_000;
const DECODE_FAILED = "Media decoder failed. Check the recording and FFmpeg fd support.";
const UNAVAILABLE = "Media decoder unavailable. Install ffprobe and ffmpeg with fd support outside the workspace.";

export function mediaPrograms(workspaces) {
	const roots = searchScopeRoots({ workspace: process.cwd(), directories: workspaces });
	if (!roots) return {};
	return { probe: systemToolPath("ffprobe", roots, true), decode: systemToolPath("ffmpeg", roots, true) };
}

// Each child borrows a separately opened descriptor at offset zero. Closing
// stdio and terminating the child precede releasing the owner's file handle.
async function run(program, args, file, limit, signal) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(program, args, {
			windowsHide: true, cwd: path.dirname(program), stdio: [file.fd, "pipe", "ignore"],
			env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, LANG: "C" },
		});
		let failed = false, length = 0;
		const chunks = [];
		function stop() {
			failed = true;
			if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
		}
		signal.addEventListener("abort", stop, { once: true });
		child.on("error", stop);
		child.stdout.on("error", stop);
		child.stdout.on("data", bytes => {
			if (failed) return;
			if (length + bytes.length > limit) return stop();
			length += bytes.length;
			chunks.push(bytes);
		});
		child.once("close", code => {
			signal.removeEventListener("abort", stop);
			if (signal.aborted) reject(signal.reason);
			else if (failed || code !== 0 || !length) reject(new Error(DECODE_FAILED));
			else resolve(Buffer.concat(chunks, length));
		});
	});
}

function numeric(value) {
	const n = Number(value);
	return Number.isFinite(n) ? n : undefined;
}

function frameRate(value) {
	if (typeof value !== "string") return;
	const slash = value.indexOf("/");
	if (slash <= 0) return;
	const rate = Number(value.slice(0, slash)) / Number(value.slice(slash + 1));
	if (rate > 0 && Number.isFinite(rate)) return rate;
}

export async function probeTracks(file, programs, info, signal) {
	info.decoder = programs.decode && programs.probe ? "installed" : "missing";
	if (!programs.probe) return;
	try {
		const facts = JSON.parse(await run(programs.probe, PROBE, file, PROBE_BYTES, signal));
		const tracks = [];
		for (const s of facts.streams) {
			if (s.disposition?.attached_pic || !Number.isSafeInteger(s.index) || s.index < 0) continue;
			const timing = { index: s.index, start: numeric(s.start_time), duration: numeric(s.duration) };
			if (s.codec_type === "audio") {
				tracks.push({ ...timing, type: "audio", sampleRate: numeric(s.sample_rate), channels: numeric(s.channels) });
			} else if (s.codec_type === "video") {
				let rotation;
				for (const entry of s.side_data_list ?? []) if (entry.rotation !== undefined) rotation = numeric(entry.rotation);
				tracks.push({ ...timing, type: "video", width: numeric(s.width), height: numeric(s.height),
					frameRate: frameRate(s.avg_frame_rate), rotation });
			}
		}
		info.tracks = tracks;
		info.durationSeconds = numeric(facts.format?.duration);
		info.startTime = numeric(facts.format?.start_time);
	} catch {
		signal.throwIfAborted();
		info.decoder = "probe failed";
	}
}

export function chooseAudio(info, requested) {
	if (!info.tracks) throw new Error(info.decoder === "missing" ? UNAVAILABLE : DECODE_FAILED);
	let track;
	for (const t of info.tracks) {
		if (t.type === "video") throw new Error("Video tracks require frame selection. Only audio files support clip here.");
		if (t.type === "audio" && !track && (requested === undefined || t.index === requested)) track = t;
	}
	if (!track) throw new Error("No matching audio track. Check the stream index in info.");
	return track;
}

export async function decodeTrack(file, programs, track, window, signal) {
	if (!programs.decode) throw new Error(UNAVAILABLE);
	// For audio-only streams, offsets count audible output samples from the
	// beginning of the selected track, including gapless decoder trimming.
	const filter = "aresample=" + OUTPUT_HZ + ",atrim=start_sample=" + window.first + ":end_sample=" + window.last;
	const args = ["-nostdin", ...INPUT, "-threads", "1", "-i", "fd:", "-map", "0:" + track.index,
		"-filter_threads", "1", "-af", filter, "-ac", "1", "-f", "s16le", "pipe:1"];
	const samples = await run(programs.decode, args, file, window.length, signal);
	if (samples.length % 2) throw new Error(DECODE_FAILED);
	return samples;
}
