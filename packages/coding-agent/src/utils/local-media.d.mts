export function pcmAttachment(data: string, maxSeconds: number): { data: string; durationSeconds: number } | undefined;
export interface MediaLimits {
	userWav?: boolean;
	images: boolean;
	imageChars: number;
	frames: number;
	artifactBytes: number;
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
	toolImages: boolean;
	video?: {
		first: number; last: number; start: number; end: number; fps: number; points: number; tolerance: number; rotation: number; track: number;
		crop: { x: number; y: number; width: number; height: number };
		audioNotice?: string; bytes: number;
		frames: Array<{ slot: number; seconds: number; bytes: number; width: number; height: number }>;
	};
	decoder?: "installed" | "missing" | "probe failed";
	startTime?: number;
	tracks?: Array<{ index: number; type: "audio" | "video"; start?: number; duration?: number;
		sampleRate?: number; channels?: number; width?: number; height?: number; frameRate?: number; tickSeconds?: number; rotation?: number }>;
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
export function readLocalMedia(filename: string, input: { mode: "info" | "clip"; start?: number; end?: number; version?: string; audioTrack?: number;
	fps?: number; audio?: boolean; crop?: { x: number; y: number; width: number; height: number } },
	limits: MediaLimits, signal?: AbortSignal, workspace?: string, directories?: readonly string[],
	client?: { size?: { width: number; height: number } }): Promise<{ info: MediaInfo; artifact?: Buffer }>;
