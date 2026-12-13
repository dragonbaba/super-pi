export function fixtureWav() {
	// An odd-sized metadata chunk and two channels. Neither the metadata
	// nor samples outside the requested range should reach the provider.
	const b = Buffer.alloc(60 + 32000);
	b.write("RIFF"); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8);
	b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
	b.writeUInt32LE(8000, 24); b.writeUInt32LE(32000, 28);
	b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34);
	b.write("JUNK", 36); b.writeUInt32LE(7, 40); b.write("private", 44);
	b.write("data", 52); b.writeUInt32LE(32000, 56);
	for (let i = 0; i < 8000; i++) {
		b.writeInt16LE(i, 60 + i * 4);
		b.writeInt16LE(-i, 62 + i * 4);
	}
	return b;
}
