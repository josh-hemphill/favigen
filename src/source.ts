import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { maxPixels, readRaster, svgDimensions } from './image-codecs.js';
import { imageWork } from './image-work.js';
import { inspectRaster } from './raster-input.js';

const maxSourceBytes = 16 * 1024 * 1024;
const svgNamespace = 'http://www.w3.org/2000/svg';
const svgElements = new Set([
	'svg', 'g', 'defs', 'title', 'desc', 'symbol', 'use',
	'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
	'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern',
]);

export type IconSource = string | Uint8Array | ArrayBuffer;

export interface PreparedSource {
	readonly id: string;
	readonly format: 'png' | 'svg' | 'jpeg' | 'webp';
	readonly width: number;
	readonly height: number;
	readonly hasAlpha: boolean;
}

export interface Rectangle {
	left: number;
	top: number;
	width: number;
	height: number;
}

interface SourceData {
	bytes: Buffer;
	svg?: string;
	alphaBounds?: Rectangle;
}

const prepared = new WeakMap<PreparedSource, SourceData>();

export function sourceData (source: PreparedSource): SourceData {
	const data = prepared.get(source);
	if (!data) throw new TypeError('Expected a source from prepareSource()');
	return data;
}

export function digest (bytes: Uint8Array | string): string {
	return createHash('sha256').update(bytes).digest('hex');
}

async function readSource (input: IconSource): Promise<Buffer> {
	if (typeof input === 'string') {
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of createReadStream(input)) {
			size += chunk.length;
			if (size > maxSourceBytes) throw new Error('Source exceeds 16 MiB');
			chunks.push(chunk);
		}
		return Buffer.concat(chunks, size);
	}

	const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
	if (!(bytes instanceof Uint8Array)) throw new TypeError('Expected a file path or image bytes');
	if (bytes.byteLength > maxSourceBytes) throw new Error('Source exceeds 16 MiB');
	return Buffer.from(bytes);
}

function parseSvg (xml: string) {
	if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('SVG document types and entities are unsupported');
	const parser = new DOMParser({ onError: (_level, message) => { throw new Error(message) } });
	const doc = parser.parseFromString(xml, 'image/svg+xml');
	for (let child = doc.firstChild; child; child = child.nextSibling) {
		if (child.nodeType === 7 && child.nodeName !== 'xml') {
			throw new Error('SVG processing instructions are unsupported');
		}
	}
	const root = doc.documentElement;
	if (!root || root.localName !== 'svg' || root.namespaceURI !== svgNamespace) {
		throw new Error('Expected an SVG root with the SVG namespace');
	}

	const elements = doc.getElementsByTagName('*');
	if (elements.length > 50_000) throw new Error('SVG exceeds 50,000 elements');
	for (let i = 0; i < elements.length; i++) {
		const element = elements.item(i);
		if (!element) continue;
		if (element.namespaceURI !== svgNamespace || !svgElements.has(element.localName ?? '')) {
			throw new Error(`Unsupported SVG element <${element.tagName}>. Outline text and export a self-contained SVG or PNG`);
		}
		for (let j = 0; j < element.attributes.length; j++) {
			const attr = element.attributes.item(j);
			if (!attr) continue;
			const value = attr.value.trim();
			if (attr.namespaceURI === 'http://www.w3.org/2000/xmlns/') continue;
			if (/^on/i.test(attr.localName ?? attr.name) || attr.name === 'xml:base') {
				throw new Error(`Unsupported SVG attribute ${attr.name}`);
			}
			if (attr.localName === 'href' && !/^#[\w.-]+$/.test(value)) {
				throw new Error('SVG references must point to fragments in the same file');
			}
			// Reject CSS escape and comment forms before inspecting URL functions.
			const withoutLocalUrls = value.replace(/url\(\s*(['"]?)#[\w.-]+\1\s*\)/gi, '');
			if (/url\s*\(|\\|\/\*|@import/i.test(withoutLocalUrls)) {
				throw new Error('SVG styles may only refer to local fragments');
			}
		}
		for (let child = element.firstChild; child; child = child.nextSibling) {
			if (child.nodeType === 7) throw new Error('SVG processing instructions are unsupported');
		}
	}
	return root;
}

function alphaBounds ({ data, width, height }: { data: Buffer; width: number; height: number }): Rectangle {
	let left = width;
	let top = height;
	let right = -1;
	let bottom = -1;

	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (data[(y * width + x) * 4 + 3] === 0) continue;
			left = Math.min(left, x);
			top = Math.min(top, y);
			right = Math.max(right, x);
			bottom = y;
		}
	}
	if (bottom < 0) throw new Error('Artwork is fully transparent');
	return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

function svgCandidate (bytes: Buffer): boolean {
	let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
	while (start < bytes.length) {
		const byte = bytes[start];
		if (byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x20) break;
		start++;
	}
	return bytes[start] === 0x3c;
}

// Resvg reports integer bitmap dimensions. Keep the original user coordinates
// for viewBox-only artwork and viewport sizes expressed in pixels.
function svgViewport (svg: ReturnType<typeof parseSvg>, measured: { width: number; height: number }) {
	const box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
	const dimension = (axis: 'width' | 'height', index: number) => {
		const raw = svg.getAttribute(axis)?.trim();
		const extent = box?.length === 4 ? box[index] : undefined;
		if (!raw) return extent ?? measured[axis];
		const length = /^([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)?$/i.exec(raw);
		if (length) {
			const value = Number(length[1]);
			if (length[2] !== '%') return value;
			if (extent !== undefined) return extent * (value / 100);
		}
		return measured[axis];
	};
	const width = dimension('width', 2);
	const height = dimension('height', 3);
	if (!(width > 0 && height > 0 && width <= maxPixels && height <= maxPixels && width * height <= maxPixels)) {
		throw new Error('Invalid SVG dimensions. Use a smaller viewport or viewBox within 32 megapixels.');
	}
	return { width, height };
}

function assertDimensions (width: number, height: number): void {
	if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
		|| width <= 0 || height <= 0 || width * height > maxPixels) {
		throw new Error('Invalid source dimensions');
	}
}

export function assertVisible (pixels: Buffer): void {
	for (let index = 3; index < pixels.length; index += 4) {
		if (pixels[index] !== 0) return;
	}
	throw new Error('Artwork is fully transparent in this viewport. Try a tighter crop, smoother resampling, or alternate artwork.');
}

/** Validate and snapshot local artwork. Subsequent file edits cannot change this snapshot. */
export async function prepareSource (input: IconSource): Promise<PreparedSource> {
	const label = typeof input === 'string' ? input : 'image bytes';
	try {
		const bytes = await readSource(input);
		if (!bytes.length) throw new Error('Source is empty');

		const svg = svgCandidate(bytes) ? parseSvg(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) : undefined;
		const id = digest(bytes);
		if (svg) {
			const serializer = new XMLSerializer();
			const markup = serializer.serializeToString(svg);
			const measured = await imageWork(Buffer.byteLength(markup), () => svgDimensions(markup));
			const { width, height } = svgViewport(svg, measured);
			svg.setAttribute('width', String(width));
			svg.setAttribute('height', String(height));
			svg.removeAttribute('x');
			svg.removeAttribute('y');
			// The vector artwork's visibility depends on the selected crop and target size.
			const source = Object.freeze({ id, format: 'svg', width, height, hasAlpha: true } as const);
			prepared.set(source, { bytes, svg: serializer.serializeToString(svg) });
			return source;
		}

		const metadata = inspectRaster(bytes);
		assertDimensions(metadata.width, metadata.height);
		return await imageWork(bytes.length + metadata.width * metadata.height * 8, async () => {
			// Validate the entire raster, and use the decoded dimensions after EXIF orientation.
			const image = await readRaster(bytes, metadata.format);
			if (image.iccProfile) {
				try {
					image.toColorSpace('srgb');
				} catch (cause) {
					throw new Error('Unsupported ICC color profile. Convert the artwork to sRGB before importing.', { cause });
				}
			}
			const { width, height } = image;
			assertDimensions(width, height);
			const { format, hasAlpha } = metadata;
			const source = Object.freeze({ id, format, width, height, hasAlpha });
			const bounds = hasAlpha ? alphaBounds(image.bitmap) : undefined;
			prepared.set(source, { bytes, alphaBounds: bounds });
			return source;
		});
	} catch (cause) {
		throw new Error(`Could not prepare ${label}: ${(cause as Error).message}`, { cause });
	}
}
