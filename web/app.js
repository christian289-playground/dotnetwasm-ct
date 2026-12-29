import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { boot, fail, generate, model, part, ready } from './lab.js';
import { defectTypes, materialOf, materials, specimens } from './specimens.js';
import { createStage } from './stage.js';

const $ = id => document.getElementById(id);
const SLICES = 64, VIEWS_PER_SECOND = 64, MAX_DEFECTS = 8;
const fields = [
  ['size', '크기', 'mm'], ['x', '좌우', 'mm'], ['z', '앞뒤', 'mm'], ['y', '높이', 'mm'], ['tilt', '기울기', '°']
];

let scanner, heap, stage;
let current, defects = [], selected = -1, slice = SLICES / 2;
let n = 128, pixel, thickness, height, peak = 1;
let views = 0, range = 180, done = 0, running = false, loading = 0;
let shown = 0, assessed = 0, lastFrame = 0, volumeStale = true;
const cutters = new Map(), stl = new STLLoader();

const floats = (address, length) => heap().subarray(address >> 2, (address >> 2) + length);

function triangles(mesh, matrix) {
  const { position } = mesh.geometry.attributes, { index } = mesh.geometry;
  const count = index ? index.count : position.count, points = new Float32Array(count * 3), v = new THREE.Vector3();
  for (let i = 0; i < count; i++) {
    v.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix).toArray(points, i * 3);
  }
  return points;
}

function send(points) {
  floats(scanner.MeshBuffer(points.length), points.length).set(points);
  return points.length;
}

const meshesOf = root => { const list = []; root.traverse(o => { if (o.isMesh) list.push(o); }); return list; };

async function chooseSpecimen(id) {
  const ticket = ++loading, spec = specimens[id];
  running = false;
  $('progress').value = 0;
  $('progress-text').textContent = '시편 불러오는 중';
  $('specimens').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.id === id));
  const root = new THREE.Group();
  root.add(spec.model ? await model(spec.model) : await part(spec.code));
  if (ticket !== loading) return;

  // Metres to millimetres, long axis upright, scan window from 0 to `span`, axis through its middle.
  const inner = root.children[0];
  if (spec.turn) inner.rotation.set(...spec.turn);
  inner.scale.multiplyScalar(1000);
  root.updateMatrixWorld(true);
  const parts = meshesOf(root).map(mesh => ({ mesh, material: spec.material ?? materialOf(mesh), points: triangles(mesh, mesh.matrixWorld) }));
  const solids = parts.filter(p => p.material);
  let bottom = Infinity, top = -Infinity;
  for (const { points } of solids) for (let i = 1; i < points.length; i += 3) { bottom = Math.min(bottom, points[i]); top = Math.max(top, points[i]); }
  const base = spec.from === 'top' ? top + spec.span * .02 - spec.span : bottom - spec.span * .02;
  const box = [Infinity, -Infinity, Infinity, -Infinity];
  const inWindow = (points, visit) => {
    for (let t = 0; t < points.length; t += 9) {
      const a = points[t + 1], b = points[t + 4], c = points[t + 7];
      if (Math.max(a, b, c) < base || Math.min(a, b, c) > base + spec.span) continue;
      for (let i = t; i < t + 9; i += 3) visit(points[i], points[i + 2]);
    }
  };
  for (const { points } of solids) inWindow(points, (x, z) => {
    box[0] = Math.min(box[0], x); box[1] = Math.max(box[1], x); box[2] = Math.min(box[2], z); box[3] = Math.max(box[3], z);
  });
  const cx = (box[0] + box[1]) / 2, cz = (box[2] + box[3]) / 2;
  let radius = 0;
  for (const { points } of solids) inWindow(points, (x, z) => { radius = Math.max(radius, Math.hypot(x - cx, z - cz)); });
  for (const { points } of solids) for (let i = 0; i < points.length; i += 3) {
    points[i] -= cx; points[i + 1] -= base; points[i + 2] -= cz;
  }
  inner.position.set(-cx, -base, -cz);

  current = { id, spec, solids, fov: radius * 2.08 };
  height = spec.span;
  defects = spec.defects.map(d => ({ ...d }));
  selected = defects.length ? 0 : -1;
  stage.setSpecimen(root, parts.map(({ mesh, material }) => ({
    mesh, tint: material ? materials[material].tint : null, glass: material === 'glass' || material === 'liquid'
  })), current.fov, height);
  slice = Math.min(SLICES - 1, Math.floor((defects[0]?.y ?? height / 2) / height * SLICES));
  $('slice').value = slice;
  buildDefectForm();
  voxelize();
  start();
}

function voxelize() {
  n = +$('size').value;
  pixel = current.fov / n;
  thickness = height / SLICES;
  scanner.Setup(n, SLICES, pixel, thickness, 0);
  current.volume = 0;
  for (const { points, material } of current.solids) current.volume += scanner.AddSolid(send(points), materials[material].mu);
  const names = [...new Set(current.solids.map(s => materials[s.material].name))].join(', ');
  $('specimen-info').textContent = `${current.spec.model ? 'NVIDIA SimReady 모형' : 'Sculta로 깎은 블록'} · ${names} · 촬영 구간 지름 ${current.fov.toFixed(1)} mm, 높이 ${height} mm`;
  $('resolution').textContent = `지금 복셀은 가로 ${pixel.toFixed(2)} mm, 높이 ${thickness.toFixed(2)} mm입니다. 이보다 얇은 틈은 주변 재질과 섞여 흐려지고, 대략 ${(pixel * 2).toFixed(2)} mm보다 작은 결함은 구분하기 어렵습니다.`;
  applyDefects();
}

// STL parses synchronously, so sliders edit the cut directly. It keeps millimetres and Sculta's Z-up axes.
function cutter(type, size) {
  const id = `${type}:${size}`;
  if (!cutters.has(id)) cutters.set(id, stl.parse(generate(defectTypes[type].code(size), 'stl').bytes.buffer).rotateX(-Math.PI / 2));
  return cutters.get(id);
}

/** Cuts the current defects out of the voxelized part. Any scan of the old part is discarded. */
function applyDefects() {
  scanner.ResetDefects();
  const meshes = defects.map(d => {
    const mesh = new THREE.Mesh(cutter(d.type, d.size));
    mesh.position.set(d.x, d.y, d.z);
    mesh.rotation.z = d.tilt * Math.PI / 180;
    mesh.updateMatrix();
    d.removed = scanner.AddDefect(send(triangles(mesh, mesh.matrix)), materials[d.fill].mu);
    return mesh;
  });
  stage.setDefects(meshes, selected);
  showDefects();
  discardScan();
}

function buildDefectForm() {
  const limit = current.fov / 2;
  const ranges = {
    size: [current.fov * .02, current.fov * .35], x: [-limit, limit], z: [-limit, limit], y: [0, height], tilt: [-90, 90]
  };
  $('defect-fields').replaceChildren(...fields.map(([key, label]) => {
    const row = document.createElement('label'), input = document.createElement('input'), out = document.createElement('output');
    const [min, max] = ranges[key];
    Object.assign(input, { type: 'range', id: `defect-${key}`, step: key === 'tilt' ? 1 : .1, min: Math.ceil(min * 10) / 10, max: Math.floor(max * 10) / 10 });
    out.id = `defect-${key}-out`;
    input.addEventListener('input', () => { defects[selected][key] = +input.value; if (key === 'y') followDefect(); applyDefects(); });
    row.append(label, input, out);
    return row;
  }));
}

function showDefects() {
  const active = defects[selected];
  $('defects').replaceChildren(...defects.map((d, i) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = `${i + 1} ${defectTypes[d.type].name}`;
    button.setAttribute('aria-pressed', i === selected);
    button.addEventListener('click', () => { selected = i; followDefect(); applyDefects(); $('defects').children[i].focus(); });
    return button;
  }));
  $('defect-form').hidden = !active;
  $('defect-remove').disabled = !active;
  $('defect-add').disabled = defects.length >= MAX_DEFECTS;
  if (!active) { $('defect-info').textContent = '결함이 없는 정상 부품입니다.'; return; }
  for (const [key, , unit] of fields) {
    $(`defect-${key}`).value = active[key];
    $(`defect-${key}-out`).textContent = `${active[key].toFixed(key === 'tilt' ? 0 : 1)} ${unit}`;
  }
  $('defect-fill').value = active.fill;
  $('defect-info').textContent = active.removed > 0
    ? `재질 ${active.removed < 1 ? active.removed.toFixed(3) : active.removed.toFixed(1)} mm³를 바꿨습니다.`
    : '이 위치에는 재질이 없어 결과가 달라지지 않습니다. 원본 단면에서 부품 위를 눌러 옮기세요.';
}

function followDefect() {
  slice = Math.min(SLICES - 1, Math.floor(defects[selected].y / height * SLICES));
  $('slice').value = slice;
}

/** Any change to the part or the beam invalidates what was measured. */
function discardScan() {
  running = false;
  range = +$('range').value;
  views = +$('views').value;
  $('range-out').textContent = `${range}°`;
  $('views-out').textContent = `${views}장`;
  scanner.StartScan(views, range, +$('photons').value, $('filter').value);
  peak = scanner.Peak() || 1;
  done = 0;
  volumeStale = true;
  stage.setAngle(0);
  stage.setFilm(null);
  stage.setBeam(false);
  show(true);
}

function start() {
  if (done >= views) discardScan();
  running = true;
  lastFrame = 0;
  stage.setBeam(true);
  showProgress();
}

function toggle() {
  if (!running) return start();
  running = false;
  stage.setBeam(false);
  show(true);
}

function showProgress() {
  const finished = done >= views;
  $('run').textContent = running ? '일시정지' : finished ? '다시 촬영' : done ? '이어서 촬영' : '촬영 시작';
  $('progress-text').textContent = finished ? `촬영 완료 · ${views}장` : running ? `촬영 중 · ${done} / ${views}장` : done ? `일시정지 · ${done} / ${views}장` : '촬영 전';
  $('angle').textContent = `${(Math.max(0, done - 1) * range / views).toFixed(1)}°`;
  $('progress').value = done / views;
  $('restart').disabled = !done;
}

function paint(canvas, width, rows, colour) {
  if (canvas.width !== width || canvas.height !== rows) Object.assign(canvas, { width, height: rows });
  const image = new ImageData(width, rows), out = new Uint32Array(image.data.buffer);
  for (let i = 0; i < out.length; i++) out[i] = colour(i);
  canvas.getContext('2d').putImageData(image, 0, 0);
}
const rgb = (r, g, b) => (255 << 24 | b << 16 | g << 8 | r) >>> 0;
const ramp = (stops) => Uint32Array.from({ length: 256 }, (_, i) => {
  const at = i / 255 * (stops.length - 1), k = Math.min(stops.length - 2, Math.floor(at)), t = at - k;
  return rgb(...stops[k].map((c, j) => Math.round(c + (stops[k + 1][j] - c) * t)));
});
const grey = ramp([[8, 9, 12], [250, 250, 255]]);
const violet = ramp([[8, 9, 12], [64, 38, 140], [178, 120, 255], [255, 246, 255]]);
const signed = ramp([[90, 226, 255], [22, 110, 140], [12, 13, 17], [160, 62, 44], [255, 140, 108]]);
const shade = (table, value) => table[value <= 0 ? 0 : value >= 1 ? 255 : value * 255 | 0];

/** Repaints the slice panels from the .NET buffers. */
function show(settled) {
  const pixels = n * n, rmse = scanner.Slice(slice);
  const data = floats(scanner.SliceBuffer(), pixels * 2);
  paint($('truth'), n, n, i => shade(grey, data[i] / peak));
  paint($('recon'), n, n, i => shade(grey, data[pixels + i] / peak));
  paint($('error'), n, n, i => shade(signed, done ? .5 + (data[pixels + i] - data[i]) / peak : .5));
  $('empty').hidden = done > 0;

  const sinogram = floats(scanner.SinogramBuffer(), views * n * SLICES);
  let high = 1e-6;
  for (let i = slice; i < done * n * SLICES; i += SLICES) high = Math.max(high, sinogram[i]);
  paint($('sinogram'), n, views, i => i < done * n ? shade(violet, sinogram[i * SLICES + slice] / high) : 0xff1b1614);
  if (done) {
    const film = new Uint8Array(n * SLICES * 4), start = (done - 1) * n * SLICES;
    for (let k = 0, o = 0; k < SLICES; k++) for (let u = 0; u < n; u++, o += 4) {
      const light = 28 + 227 * Math.min(1, Math.exp(-sinogram[start + u * SLICES + k]));
      film[o] = light * .86; film[o + 1] = light * .9; film[o + 2] = light; film[o + 3] = 255;
    }
    stage.setFilm(film, n, SLICES);
    stage.setAngle((done - 1) * range / views * Math.PI / 180);
  }

  const level = (slice + .5) * thickness;
  stage.setSlice(level);
  $('slice-out').textContent = `${level.toFixed(1)} mm`;
  $('slice-rmse').innerHTML = done ? `${rmse.toFixed(3)} <small>cm⁻¹</small>` : '–';
  const d = defects[selected], marker = $('marker');
  marker.hidden = !d || Math.abs(d.y - level) > d.size * (d.type === 'drill' ? 2 : .6);
  if (d) {
    marker.style.left = `${50 + d.x / current.fov * 100}%`;
    marker.style.top = `${50 + d.z / current.fov * 100}%`;
    marker.style.width = `${d.size * 1.35 / current.fov * 100}%`;
  }
  showProgress();
  const now = performance.now();
  if (settled || now - assessed > 600) {
    assess();
    if (stage.mode === 'recon' && volumeStale) sendVolume();
    assessed = performance.now();
  }
  shown = performance.now();
}

function sendVolume() {
  const length = n * n * SLICES, address = scanner.VolumeBuffer(peak);
  stage.setVolume(new Uint8Array(heap().buffer, address, length), n, SLICES);
  volumeStale = false;
}

function assess() {
  if (!done) {
    for (const id of ['rmse', 'psnr', 'recovery']) $(id).textContent = '–';
    $('advice').textContent = '조건이 바뀌면 이전 측정값은 지워집니다. 촬영해서 결과를 확인하세요.';
    return;
  }
  const [rmse, psnr, recovery] = scanner.Quality();
  $('rmse').innerHTML = `${rmse.toFixed(3)} <small>cm⁻¹ · 최대값의 ${(rmse / peak * 100).toFixed(1)}%</small>`;
  $('psnr').innerHTML = `${psnr.toFixed(1)} <small>dB</small>`;
  $('recovery').innerHTML = Number.isNaN(recovery) ? '<small>결함 없음</small>' : `${(recovery * 100).toFixed(0)}<small>%</small>`;
  const enough = Math.ceil(Math.PI / 2 * n * range / 180);
  $('advice').textContent = done < views ? '투영이 쌓일수록 단면이 또렷해집니다.'
    : range < 180 ? `${180 - range}° 구간을 찍지 않아 그 방향의 경계가 번집니다.`
    : $('filter').value === 'none' ? '필터가 없으면 투영이 겹쳐 전체가 흐려집니다. 램프 필터와 비교해 보세요.'
    : views < enough * .7 ? `이 해상도에는 약 ${enough}장이 알맞습니다. 지금은 줄무늬가 남습니다.`
    : +$('photons').value ? '광자가 적을수록 두꺼운 부분을 지난 투영에 잡음이 커집니다.'
    : '결함 대비 회복이 100%에 가까울수록 결함이 원래 밝기로 복원된 것입니다.';
}

function tick(now) {
  requestAnimationFrame(tick);
  try {
    if (running) {
      const due = lastFrame ? Math.max(1, Math.round((now - lastFrame) * VIEWS_PER_SECOND / 1000)) : 1;
      lastFrame = now;
      const stop = performance.now() + 90;
      for (let i = 0; i < due && done < views && performance.now() < stop; i++) done = scanner.Step();
      volumeStale = true;
      if (done >= views) { running = false; stage.setBeam(false); show(true); }
      else if (performance.now() - shown > 70) show(false);
    }
    stage.render();
  } catch (error) {
    running = false;
    fail(error);
  }
}

function moveDefect(event) {
  const box = $('truth').getBoundingClientRect(), limit = current.fov / 2;
  const at = (value, size) => Math.round(THREE.MathUtils.clamp((value / size - .5) * current.fov, -limit, limit) * 10) / 10;
  const d = defects[selected];
  d.x = at(event.clientX - box.left, box.width);
  d.z = at(event.clientY - box.top, box.height);
  d.y = Math.round((slice + .5) * thickness * 10) / 10;
  applyDefects();
}

function save() {
  const size = 420, sheet = document.createElement('canvas'), g = sheet.getContext('2d');
  Object.assign(sheet, { width: size * 4 + 100, height: size + 150 });
  g.fillStyle = '#101116';
  g.fillRect(0, 0, sheet.width, sheet.height);
  g.fillStyle = '#f4f5fa';
  g.font = '600 24px system-ui, sans-serif';
  g.fillText(`${current.spec.name} · 높이 ${$('slice-out').textContent} · ${range}° ${done}/${views}장 · ${$('filter').selectedOptions[0].text}`, 20, 42);
  g.font = '18px system-ui, sans-serif';
  [['sinogram', '시노그램'], ['truth', '원본'], ['recon', '복원'], ['error', '오차']].forEach(([id, label], i) => {
    g.drawImage($(id), 20 + i * (size + 20), 64, size, size);
    g.fillText(label, 20 + i * (size + 20), size + 92);
  });
  g.fillStyle = '#a3a8bb';
  g.fillText(`단면 RMSE ${$('slice-rmse').textContent} · 전체 RMSE ${$('rmse').textContent} · PSNR ${$('psnr').textContent} · 비의료 교육용 · 모형 NVIDIA SimReady, codepawl 변환 (CC BY 4.0)`, 20, size + 128);
  sheet.toBlob(blob => {
    const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `ct-${current.id}-${slice + 1}.png` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  });
}

function wire() {
  const guard = action => async (...args) => { try { await action(...args); } catch (error) { fail(error); } };
  for (const [id, spec] of Object.entries(specimens)) {
    const button = document.createElement('button');
    Object.assign(button, { type: 'button', textContent: spec.name });
    button.dataset.id = id;
    button.addEventListener('click', guard(() => chooseSpecimen(id)));
    $('specimens').append(button);
  }
  $('defect-type').replaceChildren(...Object.entries(defectTypes).map(([id, { name }]) => new Option(name, id)));
  $('materials').replaceChildren(...Object.values(materials).map(({ name, mu }) => {
    const row = document.createElement('tr');
    row.insertCell().textContent = name;
    row.insertCell().textContent = mu;
    return row;
  }));

  $('run').addEventListener('click', toggle);
  $('restart').addEventListener('click', () => { discardScan(); start(); });
  for (const id of ['range', 'views', 'photons']) $(id).addEventListener('input', discardScan);
  $('size').addEventListener('input', voxelize);
  $('filter').addEventListener('input', () => {
    if (!done) return discardScan();
    // Measurements stay valid: only the reconstruction runs again, up to the last measured view.
    scanner.StartReconstruction($('filter').value);
    const target = done, wasRunning = running;
    for (done = 0; done < target;) done = scanner.Step();
    volumeStale = true;
    running = wasRunning;
    show(true);
  });
  $('slice').addEventListener('input', () => { slice = +$('slice').value; show(false); });

  $('defect-add').addEventListener('click', () => {
    const size = Math.round(current.fov * .8) / 10, last = defects[selected];
    defects.push({ type: $('defect-type').value, x: last?.x ?? 0, z: last?.z ?? 0, y: Math.round((slice + .5) * thickness * 10) / 10, size, tilt: 0, fill: 'air' });
    selected = defects.length - 1;
    applyDefects();
  });
  $('defect-remove').addEventListener('click', () => { defects.splice(selected, 1); selected = defects.length - 1; applyDefects(); });
  $('defect-fill').addEventListener('input', () => { defects[selected].fill = $('defect-fill').value; applyDefects(); });
  $('truth').addEventListener('pointerdown', event => {
    // A finger may be starting a scroll, so touch waits for the tap below.
    if (!defects[selected] || event.pointerType === 'touch') return;
    $('truth').setPointerCapture(event.pointerId);
    moveDefect(event);
  });
  $('truth').addEventListener('click', event => { if (defects[selected] && event.pointerType === 'touch') moveDefect(event); });
  $('truth').addEventListener('pointermove', event => { if ($('truth').hasPointerCapture(event.pointerId)) moveDefect(event); });

  $('modes').addEventListener('click', event => {
    const mode = event.target.dataset.mode;
    if (!mode) return;
    for (const button of $('modes').children) button.setAttribute('aria-pressed', button === event.target);
    $('level-box').hidden = mode !== 'recon';
    if (mode === 'recon' && volumeStale) sendVolume();
    stage.setMode(mode);
  });
  $('level').addEventListener('input', () => { $('level-out').textContent = `${$('level').value}%`; stage.setLevel($('level').value / 100); });
  $('camera').addEventListener('click', () => stage.frameCamera());
  $('view').addEventListener('keydown', event => {
    const turn = { ArrowLeft: [-.12, 0], ArrowRight: [.12, 0], ArrowUp: [0, -.08], ArrowDown: [0, .08] }[event.key];
    if (turn) { event.preventDefault(); stage.orbit(...turn); }
  });
  addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.code === 'Space' && !event.target.closest('button, select, input, a')) { event.preventDefault(); toggle(); }
    const move = { '[': -1, ']': 1 }[event.key];
    if (move) { slice = THREE.MathUtils.clamp(slice + move, 0, SLICES - 1); $('slice').value = slice; show(false); }
  });
  $('save').addEventListener('click', save);
}

try {
  const { exports, runtime } = await boot();
  scanner = exports.Scanner;
  heap = () => runtime.localHeapViewF32();
  stage = await createStage($('scene'));
  wire();
  await chooseSpecimen('bearing');
  requestAnimationFrame(tick);
  ready();
} catch (error) {
  fail(error);
}
