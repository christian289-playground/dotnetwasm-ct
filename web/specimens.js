// Linear attenuation, per centimetre: rounded textbook-scale values near 200 keV.
// The models carry no measured X-ray properties, so these are assumptions of the experiment.
export const materials = {
  steel: { name: '강철', mu: 1.15, tint: 0x8fc6ff },
  aluminium: { name: '알루미늄', mu: 0.33, tint: 0xa9c9ff },
  glass: { name: '유리', mu: 0.28, tint: 0x7fe3e0 },
  rubber: { name: '고무', mu: 0.16, tint: 0xb29aff },
  plastic: { name: '플라스틱', mu: 0.14, tint: 0xffb07a },
  liquid: { name: '액체', mu: 0.137, tint: 0x5aa2ff },
  tungsten: { name: '텅스텐 이물', mu: 15 },
  air: { name: '공기', mu: 0 }
};

// `span` is the scanned height in mm, measured down from the top or up from the bottom.
// `turn` stands the long axis of a part along the rotation axis.
export const specimens = {
  bearing: {
    name: '볼 베어링', model: 'consumable_bearing_ball_d01', span: 8.2, from: 'bottom',
    defects: [{ type: 'drill', x: 9.6, y: 5.2, z: 0, size: 1.6, tilt: 0, fill: 'air' }]
  },
  mallet: {
    name: '고무망치 머리', model: 'handTool_hammer_rubberMallet_a01', span: 84, from: 'top', turn: [0, 0, -Math.PI / 2],
    defects: [{ type: 'cluster', x: 0, y: 46, z: 36, size: 18, tilt: 0, fill: 'air' }]
  },
  wrench: {
    name: '1/2인치 렌치 머리', model: 'handTool_wrench_1_2in_b01', span: 38, from: 'top', turn: [0, 0, Math.PI / 2],
    defects: [{ type: 'pore', x: 0, y: 8, z: 0, size: 3, tilt: 0, fill: 'air' }]
  },
  bottle: {
    name: '실험실 앰풀', model: 'bottle_laboratory_b01', span: 14, from: 'bottom',
    defects: [{ type: 'pore', x: 1, y: 6, z: 1, size: 2.4, tilt: 0, fill: 'air' }]
  },
  phantom: {
    name: 'Sculta 분해능 블록', material: 'aluminium', span: 26, from: 'bottom',
    // A turned block with through holes of 8, 4, 2, 1 and 0.5 mm, cut as real booleans.
    code: `units("mm")
def ring(r, a) = (r * cos(a * pi / 180), r * sin(a * pi / 180), 13)
block = cyl(20, 24, segs=96, z0=1)
  | cut(cyl(4, 40, segs=48, at=(0,0,13)))
  | cut(cyl(2, 40, segs=32), at=[ring(12, 0), ring(12, 60)])
  | cut(cyl(1, 40, segs=24), at=[ring(12, 100), ring(12, 125), ring(12, 150)])
  | cut(cyl(0.5, 40, segs=16), at=[ring(12, 185), ring(12, 200), ring(12, 215), ring(12, 230)])
  | cut(cyl(0.25, 40, segs=12), at=[ring(12, 265), ring(12, 275), ring(12, 285), ring(12, 295), ring(12, 305)])`,
    defects: [{ type: 'crack', x: 8, y: 13, z: 13, size: 9, tilt: 20, fill: 'air' }]
  }
};

// Closed cutters, one unit = 1 mm. `d` is the size on the slider.
export const defectTypes = {
  pore: { name: '기공', code: d => `units("mm")\ncut = sphere(${d / 2}, segs=32)` },
  drill: {
    name: '드릴 구멍',
    code: d => `units("mm")\ncut = cyl(${d / 2}, ${d * 3}, segs=32) | add(cone(${d / 2000}, ${d / 2}, ${d * .35}, segs=32, z0=${-d * 1.83}))`
  },
  crack: { name: '균열', code: d => `units("mm")\ncut = ellipsoid(${d / 2}, ${d * .05}, ${d * .32})` },
  cluster: {
    name: '기공 군집',
    code: d => `units("mm")\ncut = union([${[[0, 0, 0, .2], [.3, .08, .1, .13], [-.24, .2, -.1, .15], [.05, -.32, .14, .14], [-.1, -.1, -.36, .12], [.12, .2, .33, .11]]
      .map(([x, y, z, r]) => `sphere(${r * d}, segs=20, at=(${x * d},${y * d},${z * d}))`).join(', ')}])`
  }
};

export function materialOf(mesh) {
  // The printed label is an open sheet with no volume, so rays cannot be integrated through it.
  if (mesh.name.startsWith('decal')) return null;
  const name = mesh.material.name;
  return /liquid/.test(name) ? 'liquid' : /glass/.test(name) ? 'glass' : /metal/.test(name) ? 'steel'
    : /rubber/.test(name) ? 'rubber' : 'plastic';
}
