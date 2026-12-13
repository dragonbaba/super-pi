import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { MAX_AUDIO_SECONDS, MAX_DECODED_AUDIO_BYTES, RESERVED_AUDIO_BYTES_PER_SECOND, type AudioContent } from "@super-pi/ai";
import { createVideoSession, VIDEO_FRAME_LIMIT, VIDEO_INLINE_LIMIT, type ClientVideo, type VideoOptions, type VideoSession } from "@super-pi/ai/api/openai-video";
import { IMAGE_LIMIT } from "./core/sandbox/mxc-file-limits.mjs";
import { readLocalMedia, type MediaLimits } from "./utils/local-media.mjs";

export type { VideoSession, VideoOptions };
export type VideoSource = { execution: "client"; workspace: string; path: string } | { execution: "server"; fileId: string };

function limits(images: boolean, audio: boolean, remaining: number, inline: number): MediaLimits {
	return {
		images, imageChars: Math.min(inline, Math.floor(IMAGE_LIMIT / 3) * 4), frames: VIDEO_FRAME_LIMIT,
		artifactBytes: IMAGE_LIMIT, audio, seconds: MAX_AUDIO_SECONDS, bytes: IMAGE_LIMIT, remaining,
		byteRate: RESERVED_AUDIO_BYTES_PER_SECOND,
	};
}

/** Explicit trusted host input only. Neither a model path nor an agent sandbox fallback. */
async function openLocalVideo(workspace: string, path: string, signal?: AbortSignal): Promise<ClientVideo> {
	const root = await realpath(workspace);
	const filename = resolve(root, path);
	const { info } = await readLocalMedia(filename, { mode: "info" }, limits(false, false, MAX_DECODED_AUDIO_BYTES, VIDEO_INLINE_LIMIT),
		signal, root, [root]);
	const track = info.tracks?.find(t => t.type === "video");
	if (info.decoder !== "installed" || !track?.width || !track.height || !track.frameRate || (track.rotation ?? 0) % 90 !== 0) {
		throw new Error("An installed FFmpeg and a video with known dimensions and frame rate are required.");
	}
	const swap = (track.rotation ?? 0) % 180 !== 0;
	// Matroska format duration can be the final timestamp including the mux offset.
	const origin = info.startTime ?? 0;
	const end = info.durationSeconds ?? 0;
	const duration = track.duration ? track.duration + (track.start ?? origin) - origin :
		info.format.startsWith("EBML") && origin > 0 && end > origin ? end - origin : end;
	const metadata = { duration_seconds: duration, width: swap ? track.height : track.width, height: swap ? track.width : track.height,
		source_fps: track.frameRate, has_audio: info.tracks!.some(t => t.type === "audio") };
	const version = info.version;
	return {
		metadata,
		async read(selection, stop, remaining, inline) {
			const { start, end, audio, frames } = selection;
			const { info, artifact } = await readLocalMedia(filename, {
				mode: "clip", start, end, version, audio, fps: frames?.fps, crop: frames?.crop,
			}, limits(!!frames, audio, remaining, inline), stop, root, [root], { size: frames?.size });
			if (!info.video || !artifact || artifact.length > IMAGE_LIMIT) throw new Error("Video selection unavailable.");
			const images = [];
			let offset = 0;
			for (const frame of info.video.frames) {
				const next = offset + frame.bytes;
				images.push({ seconds: frame.seconds, png: artifact.subarray(offset, next) });
				offset = next;
			}
			let soundtrack: AudioContent | undefined;
			if (audio) {
				if (!info.outputHz || !info.clipSeconds || info.startSeconds === undefined || offset >= artifact.length ||
					Math.abs(info.startSeconds - start) >= 1 / info.outputHz || Math.abs(end - start - info.clipSeconds) > 1 / info.outputHz) {
					throw new Error("Soundtrack unavailable for the selected interval.");
				}
				soundtrack = { type: "audio", mimeType: "audio/wav", startSeconds: start, durationSeconds: info.clipSeconds,
					data: artifact.toString("base64", offset) };
			}
			return { frames: images, audio: soundtrack };
		},
	};
}

/** Bind one user-selected file to a separate paid Responses session. No requests until ask(). */
export async function openOpenAIVideo(options: VideoOptions & { source: VideoSource; signal?: AbortSignal }): Promise<VideoSession> {
	const source = options.source;
	options.signal?.throwIfAborted();
	if (!options.apiKey?.trim()) throw new Error("Provide an explicit OpenAI API key for video.");
	if (source.execution === "server") return createVideoSession(options, { fileId: source.fileId });
	if (source.execution !== "client") throw new Error("Choose client or server video execution.");
	const local = await openLocalVideo(source.workspace, source.path, options.signal);
	options.signal?.throwIfAborted();
	return createVideoSession(options, local);
}
