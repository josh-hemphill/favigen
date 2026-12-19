import { imageSize } from 'image-size';

// cSpell:ignore IHDR IEND ANMF ALPH

interface RasterInfo {
	format: 'png' | 'jpeg' | 'webp';
	width: number;
	height: number;
	hasAlpha: boolean;
}

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function readPng (bytes: Buffer): RasterInfo {
	if (bytes.length < 33 || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') {
		throw new Error('Invalid PNG header');
	}
	let hasAlpha = bytes[25] === 4 || bytes[25] === 6;
	for (let offset = 33; offset + 12 <= bytes.length;) {
		const type = bytes.toString('ascii', offset + 4, offset + 8);
		offset += bytes.readUInt32BE(offset) + 12;
		if (offset > bytes.length || type === 'IHDR') throw new Error('Invalid PNG chunk');
		if (type === 'acTL') throw new Error('Animated images are unsupported');
		if (type === 'tRNS') hasAlpha = true;
		if (type === 'IEND') break;
	}
	return { format: 'png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), hasAlpha };
}

function readWebp (bytes: Buffer): RasterInfo {
	const end = bytes.readUInt32LE(4) + 8;
	if (end < 20 || end > bytes.length) throw new Error('Invalid WebP container length');
	let canvas: { width: number; height: number } | undefined;
	let image: { width: number; height: number } | undefined;
	let hasAlpha = false;

	for (let offset = 12; offset + 8 <= end;) {
		const type = bytes.toString('ascii', offset, offset + 4);
		const size = bytes.readUInt32LE(offset + 4);
		const data = offset + 8;
		offset = data + size + (size % 2);
		if (offset > end) throw new Error('Invalid WebP chunk length');
		if (type === 'ANIM' || type === 'ANMF') throw new Error('Animated images are unsupported');
		if (type === 'VP8X') {
			if (size !== 10 || canvas) throw new Error('Invalid extended WebP header');
			if (bytes[data] & 0x02) throw new Error('Animated images are unsupported');
			hasAlpha ||= (bytes[data] & 0x10) !== 0;
			canvas = { width: bytes.readUIntLE(data + 4, 3) + 1, height: bytes.readUIntLE(data + 7, 3) + 1 };
		} else if (type === 'VP8 ' || type === 'VP8L') {
			if (image) throw new Error('Multiple WebP images are unsupported');
			if (type === 'VP8L') {
				if (size < 5 || bytes[data] !== 0x2f) throw new Error('Invalid lossless WebP header');
				const header = bytes.readUInt32LE(data + 1);
				hasAlpha ||= (header & 0x1000_0000) !== 0;
				image = { width: (header & 0x3fff) + 1, height: ((header >>> 14) & 0x3fff) + 1 };
			} else {
				if (size < 10 || bytes.readUIntBE(data + 3, 3) !== 0x9d012a) throw new Error('Invalid lossy WebP header');
				image = { width: bytes.readUInt16LE(data + 6) & 0x3fff, height: bytes.readUInt16LE(data + 8) & 0x3fff };
			}
		} else if (type === 'ALPH') {
			hasAlpha = true;
		}
	}
	if (!image || (canvas && (canvas.width !== image.width || canvas.height !== image.height))) {
		throw new Error('Invalid WebP image dimensions');
	}
	return { format: 'webp', ...image, hasAlpha };
}

/** Read a bounded raster's dimensions before allocating a decoded image. */
export function inspectRaster (bytes: Buffer): RasterInfo {
	if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) return readPng(bytes);
	if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return readWebp(bytes);
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		const { width, height } = imageSize(bytes);
		return { format: 'jpeg', width, height, hasAlpha: false };
	}
	throw new Error('Expected a static SVG, PNG, JPEG, or WebP image');
}
