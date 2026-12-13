export interface MediaLimits {
	audio: boolean;
	seconds: number;
	bytes: number;
	remaining: number;
	byteRate: number;
}
export interface MediaInfo {
	format: string;
	bytes: number;
	version: string;
	nativeWav: boolean;
	toolAudio: boolean;
	decoder?: "installed" | "missing" | "probe failed";
	startTime?: number;
	tracks?: Array<{ index: number; type: "audio" | "video"; start?: number; duration?: number;
		sampleRate?: number; channels?: number; width?: number; height?: number; frameRate?: number; rotation?: number }>;
	audioTrack?: number;
	outputHz?: number;
	short?: boolean;
	sampleRate?: number;
	channels?: number;
	durationSeconds?: number;
	startSeconds?: number;
	endSeconds?: number;
	clipSeconds?: number;
}
export function readLocalMedia(filename: string, input: { mode: "info" | "clip"; start?: number; end?: number; version?: string; audioTrack?: number },
	limits: MediaLimits, signal?: AbortSignal, workspace?: string, directories?: readonly string[]): Promise<{ info: MediaInfo; audio?: Buffer }>;
