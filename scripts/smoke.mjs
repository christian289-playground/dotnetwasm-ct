import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { verify } from './browser.mjs';
import { compareRenderers } from './renderers.mjs';

await verify(async (page, checkPage) => {
  const number = async id => parseFloat(await page.textContent(id));
  const finished = () => page.waitForFunction(() => document.querySelector('#progress').value === 1, null, { timeout: 120000 });
  const set = (id, value) => page.$eval(id, (input, v) => { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); }, value);
  async function scan() {
    await page.click('#run');
    await finished();
    return { rmse: await number('#rmse'), psnr: await number('#psnr'), recovery: await number('#recovery') };
  }
  const pixels = id => page.$eval(id, canvas => {
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    let hash = 0, light = 0;
    for (let i = 0; i < data.length; i += 4) { hash = (hash * 31 + data[i]) | 0; light += data[i] > 40; }
    return { hash, light };
  });

  // The page shares this runtime, so its first scan has to end before the test borrows the scanner.
  await finished();
  // Known answers: a cylinder has the chord length as its projection and a flat reconstruction.
  const physics = await page.evaluate(async () => {
    const runtime = globalThis.getDotnetRuntime(0);
    const { Scanner } = await runtime.getAssemblyExports('Lab');
    const heap = () => runtime.localHeapViewF32();
    const prism = (radius, low, high, sides = 128) => {
      const out = [], at = i => [radius * Math.cos(i * 2 * Math.PI / sides), radius * Math.sin(i * 2 * Math.PI / sides)];
      for (let i = 0; i < sides; i++) {
        const [a, b] = at(i), [c, d] = at(i + 1);
        out.push(a, low, b, a, high, b, c, high, d, a, low, b, c, high, d, c, low, d, 0, high, 0, c, high, d, a, high, b, 0, low, 0, a, low, b, c, low, d);
      }
      return out;
    };
    const load = points => { const at = Scanner.MeshBuffer(points.length) >> 2; heap().set(points, at); return points.length; };
    const n = 64, slices = 8;
    Scanner.Setup(n, slices, 1, 1, 0);
    const solid = Scanner.AddSolid(load(prism(20, 1.25, 6.5)), .5);
    const cut = Scanner.AddDefect(load(prism(5, -5, 20)), 0);
    const missed = Scanner.AddDefect(load(prism(2, 1, 6).map((v, i) => i % 3 ? v : v + 27)), 0);
    Scanner.StartScan(120, 180, 0, 'ramp');
    const centre = [];
    for (let i = 0; i < 120; i++) {
      Scanner.Step();
      const line = heap().subarray((Scanner.SinogramBuffer() >> 2) + i * n * slices, (Scanner.SinogramBuffer() >> 2) + (i + 1) * n * slices);
      centre.push((line[31 * slices + 4] + line[32 * slices + 4]) / 2);
    }
    Scanner.Slice(4);
    const recon = heap().slice((Scanner.SliceBuffer() >> 2) + n * n, (Scanner.SliceBuffer() >> 2) + 2 * n * n);
    let error = '';
    try { Scanner.StartScan(10, 200, 0, 'ramp'); } catch (e) { error = String(e); }
    return { solid, cut, missed, low: Math.min(...centre), high: Math.max(...centre), body: recon[32 * n + 32 + 12], hole: recon[32 * n + 32], error };
  });
  assert.ok(Math.abs(physics.solid / (Math.PI * 400 * 5.25) - 1) < .01, `부피 ${physics.solid}`);
  assert.ok(Math.abs(physics.cut / (Math.PI * 25 * 5.25) - 1) < .03, `절삭 부피 ${physics.cut}`);
  assert.equal(physics.missed, 0);
  // (40 mm - 10 mm) of 0.5 per cm
  assert.ok(physics.low > 1.44 && physics.high < 1.56, `선적분 ${physics.low}..${physics.high}`);
  assert.ok(Math.abs(physics.body - .5) < .03 && Math.abs(physics.hole) < .03, `복원 ${physics.body}, ${physics.hole}`);
  assert.match(physics.error, /촬영 각도/);

  await page.reload();
  await checkPage();
  await finished();
  await compareRenderers(page, '.view');
  const base = { rmse: await number('#rmse'), psnr: await number('#psnr'), recovery: await number('#recovery') };
  assert.ok(base.psnr > 18 && base.recovery > 70 && base.recovery < 130, JSON.stringify(base));
  assert.ok((await pixels('#recon')).light > 300);

  // The defect moves: the old scan is discarded, the part and its sinogram change.
  const before = { truth: await pixels('#truth'), sinogram: await pixels('#sinogram') };
  await page.click('#truth', { position: { x: 60, y: 150 } });
  assert.equal(await page.textContent('#rmse'), '–');
  assert.notEqual((await pixels('#truth')).hash, before.truth.hash);
  await scan();
  assert.notEqual((await pixels('#sinogram')).hash, before.sinogram.hash);
  await page.click('#truth', { position: { x: 20, y: 20 } });
  assert.match(await page.textContent('#defect-info'), /재질이 없어/);

  await page.click('#defect-remove');
  await scan();
  assert.equal(await page.textContent('#recovery'), '결함 없음');
  await set('#defect-type', 'crack');
  await page.click('#defect-add');
  assert.match(await page.textContent('#defects'), /균열/);

  // Fewer views, a limited range, noise and a missing filter each cost quality.
  await page.click('[data-id=phantom]');
  await finished();
  const full = { rmse: await number('#rmse'), recovery: await number('#recovery') };
  await set('#filter', 'none');
  assert.ok(await number('#rmse') > full.rmse * 1.5, '필터 없음');
  await set('#filter', 'ramp');
  assert.equal(await number('#rmse'), full.rmse);
  for (const [id, value, normal] of [['#views', 12, 180], ['#range', 60, 180], ['#photons', 1000, 0]]) {
    await set(id, value);
    assert.ok((await scan()).rmse > full.rmse * 1.15, `${id} ${value}`);
    await set(id, normal);
  }

  await page.click('#run');
  await page.waitForFunction(() => document.querySelector('#progress').value > .05);
  await page.click('#run');
  const paused = await page.$eval('#progress', p => p.value);
  assert.match(await page.textContent('#run'), /이어서/);
  await page.waitForTimeout(300);
  assert.equal(await page.$eval('#progress', p => p.value), paused);
  await page.click('#run');
  await finished();
  assert.equal(await number('#rmse'), full.rmse, '이어서 촬영한 결과가 같아야 합니다.');

  await page.click('[data-mode=recon]');
  await page.focus('#slice');
  const height = await page.textContent('#slice-out');
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await page.textContent('#slice-out'), height);
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#save')]);
  const png = await readFile(await download.path());
  assert.equal(png.toString('latin1', 1, 4), 'PNG');
  assert.ok(png.length > 40000);

  for (const id of ['mallet', 'wrench', 'bottle']) {
    await page.click(`[data-id=${id}]`);
    await finished();
    const recovery = await number('#recovery');
    assert.ok(recovery > 60 && recovery < 140, `${id} 결함 회복 ${recovery}`);
  }
  await checkPage();
});
