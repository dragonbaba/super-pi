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
	sampleRate?: number;
	channels?: number;
	durationSeconds?: number;
	startSeconds?: number;
	endSeconds?: number;
	clipSeconds?: number;
}
export function readLocalMedia(filename: string, input: { mode: "info" | "clip"; start?: number; end?: number; version?: string },
	limits: MediaLimits, signal?: AbortSignal, workspace?: string): Promise<{ info: MediaInfo; audio?: Buffer }>;
