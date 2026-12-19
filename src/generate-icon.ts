import { HorizontalAlign, Jimp, JimpMime, PNGColorType, ResizeStrategy, VerticalAlign } from 'jimp';
import { legacyImage } from './legacy-image.js';
import type { LegacyImage } from './legacy-image.js';
import { IconSize, ResolvedOptions } from './defaults.js';
import { NormalizedIcons, PngIcons } from './types.js';

const TRANSPARENT = 0x00000000;
const ROTATE_DEGREES = 90;
const SHADOW_OPACITY = 0.5;
const SHADOW_BLUR = 5;

type CanvasBackground = string | number

export function resolveCanvasBackground (
	iconDef: IconSize & NormalizedIcons,
	options: Pick<ResolvedOptions, 'background'>,
): CanvasBackground {
	const background = iconDef.background;
	if (background === true) {
		return options.background || '#ffffff';
	}
	if (typeof background === 'string') {
		return background;
	}
	if (iconDef.transparent === false) {
		return options.background || '#ffffff';
	}
	return TRANSPARENT;
}

/** Resize, pad, and encode one PNG plane for an icon definition. */
export async function generateIcon (
	iconDef: IconSize & NormalizedIcons,
	img: LegacyImage,
	options: Pick<ResolvedOptions, 'background' | 'pixel_art'>,
): Promise<Buffer> {
	const width = (iconDef as PngIcons).width;
	const height = (iconDef as PngIcons).height;
	if (!width || !height) {
		throw new Error(`Invalid icon size for ${iconDef.name || 'icon'}`);
	}

	const offsetPercent = iconDef.offset ?? 0;
	const offset = Math.round(Math.max(width, height) * offsetPercent / 100) || 0;
	const innerWidth = Math.max(1, width - offset * 2);
	const innerHeight = Math.max(1, height - offset * 2);
	const fitted = img.clone().contain({
		w: innerWidth,
		h: innerHeight,
		align: HorizontalAlign.CENTER | VerticalAlign.MIDDLE,
		mode: options.pixel_art ? ResizeStrategy.NEAREST_NEIGHBOR : undefined,
	});
	const canvas = legacyImage(new Jimp({ width, height, color: resolveCanvasBackground(iconDef, options) }));
	canvas.composite(fitted, offset, offset);

	if (iconDef.rotate) {
		canvas.rotate(ROTATE_DEGREES);
	}
	if (iconDef.overlayShadow) {
		canvas.shadow({
			opacity: SHADOW_OPACITY,
			blur: SHADOW_BLUR,
		});
	}

	return canvas.getBuffer(JimpMime.png, { colorType: PNGColorType.COLOR_ALPHA });
}
