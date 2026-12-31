import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { createSwitch } from '../silk/switch.js';
import { part } from './lab.js';

const SPAN = 2.5; // Largest side of the scanned volume in scene units.

const ring = (count, radius) => `[(${radius} * cos(2 * pi * i / ${count}), ${radius} * sin(2 * pi * i / ${count}), 0) for i in range(${count})]`;
const square = r => `[(${-r},${-r}),(${r},${-r}),(${r},${r}),(${-r},${r})]`;
const machine = [
  ['shell', `a = box(9, 2.1, 0.22, z0=-1.12) | bevel(vertical, 0.18, segs=4) | cut(box(8.2, 0.12, 0.12), at=[(0,-0.7,-0.9),(0,0.7,-0.9)])`],
  ['shell', `a = box(0.5, 1.3, 0.75, z0=-0.95) | bevel(vertical, 0.08, segs=2) | move(3.12, 0, 0)`],
  ['shell', `a = box(0.42, 3.3, 3.2) | bevel(all, 0.07, segs=2) | cut(box(0.2, 2.86, 2.76, at=(-0.2,0,0))) | move(3.1, 0, 1.35)`],
  ['shell', `a = loft([(0, ${square(.62)}), (0.9, ${square(1.48)}), (1.15, ${square(1.48)})]) | rot(0, 90, 0) | cut(box(0.5, 2.7, 2.7, at=(1.15,0,0))) | move(-4.3, 0, 1.35)`],
  ['metal', `a = cyl(0.52, 0.95, segs=64) | cut(torus(0.54, 0.05, segs=64), at=[(0,0,-0.25),(0,0,-0.08),(0,0,0.09),(0,0,0.26)]) | rot(0, 90, 0) | move(-4.65, 0, 1.35)`],
  ['shell', `a = box(0.8, 1.1, 1.5, z0=-0.95) | bevel(vertical, 0.08, segs=2) | move(-4.05, 0, 0)`],
  ['metal', `a = cyl(0.95, 0.56, segs=64, z0=-0.92)`]
];
const table = [
  ['metal', `a = cyl(1.42, 0.12, segs=96, z0=-0.12) | cut(cyl(0.045, 0.4, segs=16), at=${ring(24, 1.28)})`],
  ['accent', `a = gear(72, m=0.042, h=0.12, bore=0.5, z0=-0.3)`]
];

const xrayShader = {
  vertexShader: `
    #include <clipping_planes_pars_vertex>
    varying vec3 vNormalView, vView;
    void main() {
      vec4 mvPosition = modelViewMatrix * vec4(position, 1.);
      vNormalView = normalMatrix * normal; vView = -mvPosition.xyz;
      #include <clipping_planes_vertex>
      gl_Position = projectionMatrix * mvPosition;
    }`,
  fragmentShader: `
    #include <clipping_planes_pars_fragment>
    uniform vec3 color;
    varying vec3 vNormalView, vView;
    void main() {
      #include <clipping_planes_fragment>
      float facing = abs(dot(normalize(vNormalView), normalize(vView)));
      gl_FragColor = vec4(color, .05 + .5 * pow(1. - facing, 2.6));
      #include <colorspace_fragment>
    }`
};

const volumeShader = {
  glslVersion: THREE.GLSL3,
  vertexShader: `
    out vec3 vOrigin, vDirection;
    void main() {
      vOrigin = (inverse(modelMatrix) * vec4(cameraPosition, 1.)).xyz;
      vDirection = position - vOrigin;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
    }`,
  fragmentShader: `
    precision highp float; precision highp sampler3D;
    uniform sampler3D volume; uniform float cut, level; uniform vec3 texel; uniform mat4 modelMatrix;
    in vec3 vOrigin, vDirection; out vec4 result;
    float at(vec3 p) { return texture(volume, p.yxz + .5).r; }
    void main() {
      vec3 ray = normalize(vDirection), top = vec3(.5, cut, .5);
      vec3 a = (vec3(-.5) - vOrigin) / ray, b = (top - vOrigin) / ray, near = min(a, b), far = max(a, b);
      float t = max(max(near.x, max(near.y, near.z)), 0.), end = min(far.x, min(far.y, far.z));
      if (t >= end) discard;
      vec3 p = vOrigin + ray * t;
      float value = at(p), stride = 1.75 / 180.;
      if (abs(p.y - cut) < .0005 && value > level) {
        result = vec4(mix(vec3(.10, .07, .22), vec3(.93, .90, 1.), clamp(value, 0., 1.)), 1.);
        result = linearToOutputTexel(result);
        return;
      }
      for (; t < end; t += stride) if (at(vOrigin + ray * t) > level) break;
      if (t >= end) discard;
      float low = t - stride, high = t;
      for (int i = 0; i < 5; i++) { float mid = (low + high) * .5; if (at(vOrigin + ray * mid) > level) high = mid; else low = mid; }
      p = vOrigin + ray * high;
      vec3 e = texel * 1.4, slope = vec3(
        at(p - vec3(e.x,0,0)) - at(p + vec3(e.x,0,0)), at(p - vec3(0,e.y,0)) - at(p + vec3(0,e.y,0)), at(p - vec3(0,0,e.z)) - at(p + vec3(0,0,e.z))) / e;
      vec3 normal = normalize(transpose(inverse(mat3(modelMatrix))) * slope + 1e-6), eye = normalize(-mat3(modelMatrix) * ray);
      float key = max(dot(normal, normalize(vec3(-.35, .8, .65))), 0.), rim = pow(1. - max(dot(normal, eye), 0.), 3.);
      float shine = pow(max(dot(normal, normalize(normalize(vec3(-.35, .8, .65)) + eye)), 0.), 36.);
      result = vec4(vec3(.42, .34, .72) * (.2 + .95 * key) + vec3(.3, .75, .85) * rim * .5 + shine * .45, 1.);
      result = linearToOutputTexel(result);
    }`
};

export async function createStage(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  const output = createSwitch(renderer);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.localClippingEnabled = true;
  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), .04).texture;
  scene.environmentIntensity = .38;
  pmrem.dispose();
  const camera = new THREE.PerspectiveCamera(32, 1, .1, 60);
  const controls = new OrbitControls(camera, canvas);
  Object.assign(controls, { enablePan: false, minDistance: 4, maxDistance: 22, maxPolarAngle: 1.62, enableDamping: true });
  controls.target.set(-.35, .75, 0);

  const key = new THREE.SpotLight(0xe9e4ff, 85, 0, .55, .7);
  key.position.set(-2.5, 8, 5);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.bias = -.0004;
  key.shadow.normalBias = .02;
  const rim = new THREE.DirectionalLight(0x8b6dff, 1.3);
  rim.position.set(4, 3, -6);
  scene.add(key, rim);

  const finishes = {
    shell: new THREE.MeshStandardMaterial({ color: 0x4a4e60, roughness: .48, metalness: .35 }),
    metal: new THREE.MeshStandardMaterial({ color: 0x6b7084, roughness: .38, metalness: .9 }),
    accent: new THREE.MeshStandardMaterial({ color: 0x7d62d4, roughness: .38, metalness: .75 })
  };
  const turntable = new THREE.Group(), body = new THREE.Group(), cutters = new THREE.Group();
  async function build(list, parent) {
    for (const [finish, code] of list) {
      const object = await part(code);
      object.traverse(o => { if (o.isMesh) { o.material = finishes[finish]; o.castShadow = o.receiveShadow = true; } });
      parent.add(object);
    }
  }
  await build(machine, scene);
  await build(table, turntable);
  const floor = new THREE.Mesh(new THREE.CircleGeometry(14, 64), new THREE.ShadowMaterial({ opacity: .5 }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -1.12;
  floor.receiveShadow = true;

  const specimen = new THREE.Group();
  specimen.add(body, cutters);
  turntable.add(specimen);
  scene.add(turntable, floor);

  const glow = (color, opacity) => new THREE.MeshBasicMaterial({
    color, opacity, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false
  });
  const beam = new THREE.Mesh(new THREE.BoxGeometry(6.1, 1, 1), glow(0x7a5cff, .035));
  const sheet = new THREE.Mesh(new THREE.PlaneGeometry(6.1, 1).rotateX(-Math.PI / 2), glow(0x63dfba, .16));
  beam.position.x = sheet.position.x = -.08;
  const film = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ color: 0x090a0e, toneMapped: false }));
  film.position.x = 2.97;
  film.rotation.y = -Math.PI / 2;
  const backing = new THREE.Mesh(new THREE.PlaneGeometry(2.84, 2.74), new THREE.MeshStandardMaterial({ color: 0x0b0c12, roughness: .5 }));
  backing.position.set(2.985, 1.35, 0);
  backing.rotation.y = -Math.PI / 2;
  scene.add(beam, sheet, film, backing);

  const volume = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.ShaderMaterial({
    ...volumeShader, uniforms: { volume: { value: null }, cut: { value: .5 }, level: { value: .35 }, texel: { value: new THREE.Vector3() } }
  }));
  volume.visible = false;
  specimen.add(volume);

  const floorClip = new THREE.Plane(new THREE.Vector3(0, 1, 0), .001);
  let mode = 'xray', dirty = true, frameSize, looks = [];
  const invalidate = () => { dirty = true; };
  controls.addEventListener('change', invalidate);
  output.mount(document.querySelector('.intro'), invalidate);

  function applyMode() {
    for (const { mesh, solid, xray } of looks) {
      mesh.visible = mode === 'solid' || (mode === 'xray' && !!xray);
      mesh.material = mode === 'solid' ? solid : xray ?? solid;
      mesh.castShadow = mode === 'solid';
    }
    cutters.visible = mode === 'xray';
    volume.visible = mode === 'recon';
    dirty = true;
  }

  function frameCamera() {
    const wide = camera.aspect > 1.15;
    const width = wide ? 12.4 : 6.6;
    const distance = Math.max(width / 2 / camera.aspect, 2.55) / Math.tan(camera.fov * Math.PI / 360);
    controls.target.set(wide ? -.4 : .35, .85, 0);
    camera.position.set(-.36, .36, .86).normalize().multiplyScalar(distance).add(controls.target);
    controls.update();
    dirty = true;
  }

  let aspectClass;
  new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: h } = canvas.parentElement;
    if (!w || !h) return;
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    if (aspectClass !== camera.aspect > 1.15) { aspectClass = camera.aspect > 1.15; frameCamera(); }
    dirty = true;
  }).observe(canvas.parentElement);

  return {
    invalidate, frameCamera,
    get mode() { return mode; },
    setMode(value) { mode = value; applyMode(); },
    orbit(azimuth, polar) {
      const offset = camera.position.clone().sub(controls.target), s = new THREE.Spherical().setFromVector3(offset);
      s.theta += azimuth;
      s.phi = THREE.MathUtils.clamp(s.phi + polar, .1, 1.6);
      camera.position.setFromSpherical(s).add(controls.target);
      controls.update();
      dirty = true;
    },
    /** `solids`: [{ mesh, tint }] in millimetres, already placed; tint null marks a surface the scan ignores. */
    setSpecimen(root, solids, fov, height) {
      for (const look of looks) { look.mesh.geometry.dispose(); look.solid.dispose(); look.xray?.dispose(); }
      body.clear();
      body.add(root);
      looks = solids.map(({ mesh, tint, glass }) => {
        const solid = mesh.material.clone();
        solid.clippingPlanes = [floorClip];
        if (glass) Object.assign(solid, { transparent: true, opacity: .34, depthWrite: false });
        const xray = tint === null ? null : new THREE.ShaderMaterial({
          ...xrayShader, uniforms: { color: { value: new THREE.Color(tint) } }, clipping: true, clippingPlanes: [floorClip],
          transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false
        });
        mesh.receiveShadow = true;
        return { mesh, solid, xray };
      });
      const scale = SPAN / Math.max(fov, height);
      specimen.scale.setScalar(scale);
      frameSize = { fov, height, scale };
      volume.scale.set(fov, height, fov);
      volume.position.y = height / 2;
      beam.scale.set(1, height * scale, fov * scale);
      beam.position.y = film.position.y = height * scale / 2;
      sheet.scale.set(1, 1, fov * scale);
      film.scale.set(fov * scale, height * scale, 1);
      applyMode();
    },
    setDefects(meshes, selected) {
      cutters.clear();
      meshes.forEach((mesh, i) => {
        mesh.material = new THREE.MeshStandardMaterial({
          color: i === selected ? 0xff9d80 : 0xd87870, emissive: i === selected ? 0xff6a4a : 0x90352c, emissiveIntensity: .75, roughness: .4
        });
        cutters.add(mesh);
      });
      dirty = true;
    },
    setAngle(radians) { turntable.rotation.y = radians; dirty = true; },
    setBeam(on) { beam.material.opacity = on ? .085 : .03; dirty = true; },
    setSlice(millimetres) {
      sheet.position.y = millimetres * frameSize.scale;
      volume.material.uniforms.cut.value = millimetres / frameSize.height - .5;
      dirty = true;
    },
    setLevel(value) { volume.material.uniforms.level.value = value; dirty = true; },
    /** Radiograph as RGBA rows from the bottom up; null blanks the detector. */
    setFilm(data, width, height) {
      film.material.map?.dispose();
      film.material.map = null;
      if (data) {
        const map = new THREE.DataTexture(data, width, height);
        map.colorSpace = THREE.SRGBColorSpace;
        map.minFilter = map.magFilter = THREE.LinearFilter;
        map.needsUpdate = true;
        film.material.map = map;
      }
      film.material.color.set(data ? 0xffffff : 0x090a0e);
      film.material.needsUpdate = true;
      dirty = true;
    },
    setVolume(bytes, n, slices) {
      const { uniforms } = volume.material;
      let map = uniforms.volume.value;
      if (map?.image.height !== n) {
        map?.dispose();
        map = new THREE.Data3DTexture(new Uint8Array(bytes.length), slices, n, n);
        map.format = THREE.RedFormat;
        map.minFilter = map.magFilter = THREE.LinearFilter;
        map.unpackAlignment = 1;
        uniforms.volume.value = map;
        uniforms.texel.value.set(1 / n, 1 / slices, 1 / n);
      }
      map.image.data.set(bytes);
      map.needsUpdate = true;
      dirty = true;
    },
    render() {
      controls.update();
      if (!dirty) return;
      dirty = false;
      output.render(scene, camera);
    }
  };
}
