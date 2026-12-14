// Shared by the host and the isolated read worker. Only inspect initialized
// header bytes. A container signature says nothing about playable tracks.
export const MEDIA_HEADER_BYTES = 16;

function tag(bytes, offset, value) {
	for (let i = 0; i < value.length; i++) if (bytes[offset + i] !== value.charCodeAt(i)) return false;
	return true;
}

function looksLikeRiffText(bytes) {
	for (let i = 4; i < 8; i++) {
		const byte = bytes[i];
		if ((byte < 9 || byte > 13) && (byte < 32 || byte > 126)) return false;
	}
	return true;
}

export function mediaKind(bytes, length, fileSize) {
	if (length < 4) return null;
	switch (bytes[0]) {
		case 0x52:
			if (length >= 12 && (tag(bytes, 0, "RIFF") || tag(bytes, 0, "RF64"))) {
				// Don't mistake prose like "RIFF....WAVE" for a size field.
				const size = (bytes[4] | (bytes[5] << 8) | (bytes[6] << 16) | (bytes[7] << 24)) >>> 0;
				if (size + 8 > fileSize && looksLikeRiffText(bytes)) return null;
				if (tag(bytes, 8, "WAVE")) return "WAV";
				if (tag(bytes, 8, "AVI ")) return "AVI";
			}
			break;
		case 0x4f:
			if (length >= 6 && tag(bytes, 0, "OggS") && bytes[4] === 0 && bytes[5] <= 7) return "Ogg";
			break;
		case 0x66:
			// FLAC starts with a STREAMINFO metadata block of 34 bytes.
			if (length >= 8 && tag(bytes, 0, "fLaC") && (bytes[4] & 127) === 0 &&
				bytes[5] === 0 && bytes[6] === 0 && bytes[7] === 34) return "FLAC";
			break;
		case 0x1a:
			if (bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "EBML (Matroska/WebM family)";
			break;
		case 0x49:
			if (length >= 10 && tag(bytes, 0, "ID3") && bytes[3] >= 2 && bytes[3] <= 4 && bytes[4] !== 255 &&
				((bytes[6] | bytes[7] | bytes[8] | bytes[9]) & 128) === 0) return "ID3-tagged media";
			break;
		case 0xff:
			// Require Layer III, not just MPEG sync (a UTF-16LE BOM starts FF FE).
			if ((bytes[1] & 0xe6) === 0xe2 && (bytes[1] & 0x18) !== 8 &&
				(bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 12) !== 12) return "MP3";
			if (length >= 7 && (bytes[1] & 0xf6) === 0xf0 && (bytes[2] & 60) <= 48) return "AAC (ADTS)";
			break;
		case 0:
			if (length >= 12 && tag(bytes, 4, "ftyp")) {
				const size = (bytes[1] << 16) | (bytes[2] << 8) | bytes[3];
				if (size === 1) return "ISO BMFF (extended size)";
				if (size !== 0 && size < MEDIA_HEADER_BYTES) return null;
				if (tag(bytes, 8, "avif") || tag(bytes, 8, "avis")) return "AVIF image";
				if (tag(bytes, 8, "mif1") || tag(bytes, 8, "msf1") || tag(bytes, 8, "hei") ||
					tag(bytes, 8, "hev")) return "HEIF image container";
				if (tag(bytes, 8, "qt  ")) return "QuickTime";
				if (tag(bytes, 8, "M4A ")) return "M4A";
				if (tag(bytes, 8, "iso") || tag(bytes, 8, "mp4") || tag(bytes, 8, "M4V ")) return "MP4 family";
				return "ISO BMFF";
			}
			break;
	}
	return null;
}

export function mediaFileNotice(bytes, size, count = bytes.length) {
	const kind = mediaKind(bytes, count, size);
	if (!kind) return null;
	const notice = "Binary media detected (" + kind + ", " + size + " bytes). Content omitted. ";
	if (kind === "AVIF image" || kind === "HEIF image container") return notice + "Use a supported still image for analysis.";
	return notice + 'If available, discover read_media with tool_search({query:"read_media",exact:true}), then use mode:"info" with this path before selecting a clip. Media support depends on the decoder and model route.';
}
