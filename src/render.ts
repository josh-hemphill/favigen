import { Jimp, JimpMime, PNGColorType, ResizeStrategy } from 'jimp';
import type { JimpInstance } from 'jimp';
import { createMemoryCache, notifyCacheError } from './cache.js';
import type { CacheErrorHandler, IconCache } from './cache.js';
import { encodeIco } from './ico.js';
import { maxPixels, rasterizeSvg, readRaster } from './image-codecs.js';
import { imageWork } from './image-work.js';
import { getTargets } from './plan.js';
import type { IconPlan, IconSpec, PlaneRecipe } from './plan.js';
import { assertVisible, digest, sourceData } from './source.js';
import type { PreparedSource } from './source.js';

export interface RenderedIcon extends IconSpec {
	readonly bytes: Uint8Array;
	readonly byteLength: number;
	readonly digest: string;
}

export interface RenderContext {
	readonly cache?: IconCache | false;
	readonly onCacheError?: CacheErrorHandler;
}

export interface BatchRenderContext extends RenderContext {
	readonly ids?: readonly string[];
	readonly onResult?: (icon: RenderedIcon) => void | Promise<void>;
}

const memory = createMemoryCache();
const inFlight = new WeakMap<IconCache, Map<string, Promise<Buffer>>>();

async function renderPlane (source: PreparedSource, recipe: PlaneRecipe): Promise<Buffer> {
	const data = sourceData(source);
	const { input, visible, scaledWidth, scaledHeight } = recipe;
	let image: JimpInstance;
	if (source.format === 'svg') {
		const xScale = scaledWidth / input.width;
		const yScale = scaledHeight / input.height;
		const transform = [xScale, 0, 0, yScale, -input.left * xScale - visible.left, -input.top * yScale - visible.top].join(' ');
		const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${visible.width}" height="${visible.height}"><g transform="matrix(${transform})">${data.svg}</g></svg>`;
		image = await rasterizeSvg(svg);
	} else {
		image = await readRaster(data.bytes, source.format);
		image.crop({ x: input.left, y: input.top, w: input.width, h: input.height });
		image.toColorSpace('srgb');
		if (input.width !== scaledWidth || input.height !== scaledHeight) {
			image.resize({
				w: scaledWidth, h: scaledHeight,
				mode: recipe.kernel === 'nearest' ? ResizeStrategy.NEAREST_NEIGHBOR : ResizeStrategy.LANCZOS,
			});
		}
		if (visible.width !== scaledWidth || visible.height !== scaledHeight) {
			image.crop({ x: visible.left, y: visible.top, w: visible.width, h: visible.height });
		}
	}
	assertVisible(image.bitmap.data);

	const transparent = recipe.background === 'transparent';
	const canvas = new Jimp({
		width: recipe.width, height: recipe.height, color: transparent ? 0 : recipe.background,
	});
	canvas.composite(image, recipe.left, recipe.top);
	return canvas.getBuffer(JimpMime.png, {
		colorType: transparent ? PNGColorType.COLOR_ALPHA : PNGColorType.COLOR,
	});
}

async function queuedRender (id: string, source: PreparedSource, recipe: PlaneRecipe): Promise<Buffer> {
	const vector = source.format === 'svg';
	const scaledPixels = recipe.scaledWidth * recipe.scaledHeight;
	if (!vector && scaledPixels > maxPixels) {
		throw new RangeError(`${id}: the requested cover crop would exceed the render pixel limit. Crop the source first.`);
	}
	const inputPixels = vector
		? recipe.visible.width * recipe.visible.height
		: source.width * source.height + scaledPixels;
	const resizing = !vector && (recipe.input.width !== recipe.scaledWidth || recipe.input.height !== recipe.scaledHeight);
	// Lanczos keeps a four-channel Float32 buffer between its horizontal and vertical passes.
	const intermediateBytes = resizing && recipe.kernel === 'lanczos3'
		? 16 * recipe.scaledWidth * recipe.input.height
			+ 64 * (recipe.input.width + recipe.input.height + recipe.scaledWidth + recipe.scaledHeight)
		: 0;
	const bytes = sourceData(source).bytes.length + 8 * (inputPixels + recipe.width * recipe.height) + intermediateBytes;
	return imageWork(bytes, () => renderPlane(source, recipe), id);
}

function fromCache (
	cache: IconCache | false,
	context: RenderContext,
	key: string,
	generate: () => Promise<Buffer>,
): Promise<Buffer> {
	if (!cache) return generate();
	let requests = inFlight.get(cache);
	if (!requests) {
		requests = new Map();
		inFlight.set(cache, requests);
	}
	const pending = requests.get(key);
	if (pending) return pending;

	const result = Promise.resolve().then(async () => {
		try {
			const bytes = await cache.get(key);
			if (bytes) return Buffer.from(bytes);
		} catch (error) {
			notifyCacheError(context.onCacheError, error);
		}

		const rendered = await generate();
		try {
			await cache.set(key, Uint8Array.from(rendered));
		} catch (error) {
			notifyCacheError(context.onCacheError, error);
		}
		return rendered;
	}).finally(() => requests.delete(key));
	requests.set(key, result);
	return result;
}

/** Render one planned asset, reusing shared PNG planes and ICO containers. */
export async function renderIcon (plan: IconPlan, id: string, context: RenderContext = {}): Promise<RenderedIcon> {
	const target = getTargets(plan).get(id);
	if (!target) throw new Error(`Unknown planned icon: ${id}`);
	const cache = context.cache ?? memory;
	const renderPlanes = () => Promise.all(target.planes.map(({ key, recipe }) =>
		fromCache(cache, context, key, () => queuedRender(id, target.source, recipe))));
	const { spec } = target;
	const bytes = spec.mimeType === 'image/vnd.microsoft.icon'
		? await fromCache(cache, context, spec.recipeKey, async () => {
			const planes = await renderPlanes();
			// ICO PNG frames require an alpha channel, even on an opaque canvas.
			const frames = await Promise.all(planes.map(async (plane, index) => {
				if (target.planes[index].recipe.background === 'transparent') return plane;
				return (await Jimp.fromBuffer(plane)).getBuffer(JimpMime.png, { colorType: PNGColorType.COLOR_ALPHA });
			}));
			return encodeIco(frames);
		})
		: (await renderPlanes())[0];
	return Object.freeze({
		...spec, bytes: Uint8Array.from(bytes), byteLength: bytes.length, digest: digest(bytes),
	});
}

/** Render selected IDs in plan order unless a caller supplies an explicit order. */
export async function renderIcons (plan: IconPlan, context: BatchRenderContext = {}): Promise<RenderedIcon[]> {
	const targets = getTargets(plan);
	const ids = context.ids ?? plan.ids;
	if (ids.some((id) => !targets.has(id)) || new Set(ids).size !== ids.length) {
		throw new Error('Render selection includes unknown or duplicate IDs');
	}
	return Promise.all(ids.map(async (id) => {
		const icon = await renderIcon(plan, id, context);
		await context.onResult?.(icon);
		return icon;
	}));
}
