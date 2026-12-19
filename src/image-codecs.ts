import { readFile } from 'node:fs/promises';
import { createJimp } from '@jimp/core';
import svg from '@jimp/wasm-svg';
import webp from '@jimp/wasm-webp';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { Jimp } from 'jimp';
import type { JimpInstance } from 'jimp';

export const maxPixels = 32_000_000;
const WebpImage = createJimp({ formats: [webp] });

let svgCodec: Promise<ReturnType<typeof svg>> | undefined;

function getSvgCodec (): Promise<ReturnType<typeof svg>> {
	// Share a Wasm module between the metadata probe and Jimp's SVG codec.
	svgCodec ??= readFile(new URL(import.meta.resolve('@resvg/resvg-wasm/index_bg.wasm')))
		.then((bytes) => WebAssembly.compile(new Uint8Array(bytes)))
		.then(async (resvg) => {
			try {
				await initWasm(resvg);
			} catch (error) {
				// Another consumer can share this installation of resvg.
				if (!(error instanceof Error && error.message.startsWith('Already initialized.'))) throw error;
			}
			return svg({ wasm: { resvg } });
		}).catch((error) => {
			svgCodec = undefined;
			throw error;
		});
	return svgCodec;
}

export async function svgDimensions (markup: string): Promise<{ width: number; height: number }> {
	await getSvgCodec();
	const image = new Resvg(markup, { font: { fontBuffers: [] } });
	try {
		return { width: image.width, height: image.height };
	} finally {
		image.free();
	}
}

export async function rasterizeSvg (markup: string): Promise<JimpInstance> {
	const codec = await getSvgCodec();
	return new Jimp(await codec.decode(Buffer.from(markup), { maxResolutionInMP: maxPixels / 1_000_000 }));
}

export async function readRaster (bytes: Buffer, format: 'png' | 'jpeg' | 'webp'): Promise<JimpInstance> {
	if (format === 'webp') {
		const { bitmap, iccProfile } = await WebpImage.fromBuffer(bytes);
		const image = new Jimp(bitmap);
		image.iccProfile = iccProfile;
		return image;
	}
	return Jimp.fromBuffer(bytes, {
		'image/jpeg': {
			tolerantDecoding: false,
			allowTruncated: false,
			maxResolutionInMP: maxPixels / 1_000_000,
			maxMemoryUsageInMB: 256,
		},
	});
}
