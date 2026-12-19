import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Jimp, JimpMime } from 'jimp';
import { bindIcons, createDiskCache, manifestIcons, planIcons, prepareSource, renderIcon, renderIcons } from '../src/index.js';
import { imageWork } from '../src/image-work.js';

function solidSvg (box: string, attributes = '') {
	return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box}" ${attributes}><rect width="100%" height="100%" fill="red"/></svg>`);
}

async function favicon (input: Buffer, crop?: [number, number, number, number]) {
	const plan = planIcons(await prepareSource(input), { render: { crop } });
	const icon = await renderIcon(plan, 'favicon.32', { cache: false });
	return (await Jimp.fromBuffer(icon.bytes)).bitmap.data;
}

const red = new Jimp({ width: 32, height: 32, color: '#ff0000' }).bitmap.data;

it('fills every pixel when the exact fit is just below an integer in floating point', async () => {
	const raster = new Jimp({ width: 49, height: 49, color: '#ff0000' });
	expect(await favicon(await raster.getBuffer(JimpMime.png))).toEqual(red);
	expect(await favicon(solidSvg('49 49'))).toEqual(red);
});

it('excludes the next column at an integral crop edge but includes genuine partial pixels', async () => {
	const raster = new Jimp({ width: 100, height: 100, color: '#ff0000' });
	for (let y = 0; y < 100; y++) raster.setPixelColor(0x0000ffff, 30, y);
	const bytes = await raster.getBuffer(JimpMime.png);
	expect(await favicon(bytes, [0.1, 0, 0.2, 0.2])).toEqual(red);
	const wider = await favicon(bytes, [0.1, 0, 0.201, 0.2]);
	expect(wider.some((value, index) => index % 4 === 2 && value > 0)).toBe(true);
});

it('preserves fractional SVG viewports and keeps the size ceiling', async () => {
	const expected = await favicon(solidSvg('104 51'));
	expect(await favicon(solidSvg('10.4 5.1'))).toEqual(expected);
	expect(await favicon(solidSvg('104 51', 'width="10.4px" height="5.1"'))).toEqual(expected);
	await expect(prepareSource(solidSvg('6000 6000'))).rejects.toThrow(/32 megapixels/);
});

it.each(['100%', '100.0%', '50%', '1e2%'])('preserves proportional SVG dimensions at %s', async size => {
	const artwork = solidSvg('10.4 5.1', `width="${size}" height="${size}"`);
	const source = await prepareSource(artwork);
	expect(source.width).toBeCloseTo(10.4 * parseFloat(size) / 100);
	expect(source.height).toBeCloseTo(5.1 * parseFloat(size) / 100);
	expect(await favicon(artwork)).toEqual(await favicon(solidSvg('104 51')));
});

it('rejects unsupported grayscale ICC at preparation with remediation', async () => {
	// 2x2 gray PNG with a LittleCMS D50 gamma 2.2 grayscale profile.
	await expect(prepareSource('tests/gray-icc.png')).rejects.toThrow(/ICC.*sRGB/);
});

it('identifies the target when a render exceeds the working budget', async () => {
	await expect(imageWork(292019840, async () => 0, 'app.any.512')).rejects.toThrow(/app.any.512.*256 MiB/);
});

it('regenerates a valid disk record stored under the wrong recipe', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'favigen-record-'));
	try {
		const plan = planIcons(await prepareSource(solidSvg('16 16')), { ids: ['favicon.32', 'favicon.48'] });
		const cache = createDiskCache(dir);
		const [a, b] = await renderIcons(plan, { cache });
		const path = (key: string) => join(dir, 'favigen-v1', key);
		await copyFile(path(a.recipeKey), path(b.recipeKey));
		expect((await renderIcon(plan, b.id, { cache })).digest).toBe(b.digest);
		expect(await cache.get(b.recipeKey)).toEqual(b.bytes);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

it('compares fetch URLs without fragments and preserves queries and emitted fragments', async () => {
	const plan = planIcons(await prepareSource(solidSvg('16 16')), { profile: 'pwa', ids: ['app.any.192', 'app.any.512'] });
	const icons = await renderIcons(plan);
	const bind = (urls: string[]) => bindIcons(icons, new Map(icons.map((icon, i) =>
		[icon.id, { outputFileName: icon.name, url: urls[i] }])));
	expect(() => bind(['/icon.png#a', '/icon.png#b'])).toThrow(/Conflicting/);
	const options = { manifestUrl: 'https://example.org/app.webmanifest' };
	expect(() => manifestIcons(bind(['icon.png#a', '/icon.png#b']), options)).toThrow(/Conflicting/);
	const urls = ['/icon.png?v=1#a', '/icon.png?v=2#b'];
	expect(manifestIcons(bind(urls), options).map(icon => icon.src)).toEqual(urls);
});
