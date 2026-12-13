import { execFileSync } from "node:child_process";
import { join } from "node:path";

export function generateMedia(cwd: string, args: string[]) {
	execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], { cwd, windowsHide: true });
}

/** 1 ms time base, 30 fps, delayed 600 Hz track and a second 1200 Hz track. */
export function timedVideo(cwd: string) {
	generateMedia(cwd, ["-f", "lavfi", "-i", "testsrc2=size=192x108:rate=30:duration=2",
		"-itsoffset", "0.2", "-f", "lavfi", "-i", "sine=f=600:r=16000:d=1",
		"-f", "lavfi", "-i", "sine=f=1200:r=16000:d=1", "-map", "0:v", "-map", "1:a", "-map", "2:a",
		"-c:v", "ffv1", "-c:a", "pcm_s16le", "-output_ts_offset", "3", join(cwd, "timed.mkv")]);
}
