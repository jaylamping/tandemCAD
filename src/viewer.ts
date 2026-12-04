import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MeasureTool } from './measure';

export type Mode = 'select' | 'pin' | 'measure';
export type ExplodeMode = 'radial' | 'x' | 'y' | 'z';
export type Finish = 'white' | 'black' | 'clay' | 'palette';
export type Hit = { mesh: THREE.Mesh; part: string; local: THREE.Vector3; normal: THREE.Vector3; world: THREE.Vector3; snapped?: THREE.Vector3 };
export type SectionInfo = { at: number; span: number } | null;
export type ModelStats = {
  size: [number, number, number];
  tris: number;
  bodies: number;
  volumeCm3: number;
  petgGrams: number;
};

const PALETTE = [0xe4e4de, 0x4fb3bf, 0xf08c3a, 0x9b7fd1, 0x7fbf6a, 0xd9b44a, 0x5d8fd8, 0xd66a7e];

const FINISH_SPEC: Record<Exclude<Finish, 'palette'>, { color: number; roughness: number; metalness: number }> = {
  white: { color: 0xe8e7e2, roughness: 0.46, metalness: 0.04 },
  black: { color: 0x31353c, roughness: 0.42, metalness: 0.10 },
  clay:  { color: 0xb7bcc5, roughness: 0.68, metalness: 0.02 },
};

export function partPath(o: THREE.Object3D, root: THREE.Object3D): string {
  const names: string[] = [];
  for (let n: THREE.Object3D | null = o; n && n !== root; n = n.parent) names.unshift(n.name || n.type);
  return names.join('/');
}

function signedVolumeMm3(geom: THREE.BufferGeometry): number {
  const pos = geom.attributes.position;
  if (!pos) return 0;
  const idx = geom.index;
  const v0 = new THREE.Vector3();
  const v1 = new THREE.Vector3();
  const v2 = new THREE.Vector3();
  const cross = new THREE.Vector3();
  let sum = 0;
  if (idx) {
    const arr = idx.array;
    for (let i = 0; i < arr.length; i += 3) {
      v0.fromBufferAttribute(pos, arr[i]);
      v1.fromBufferAttribute(pos, arr[i + 1]);
      v2.fromBufferAttribute(pos, arr[i + 2]);
      cross.crossVectors(v1, v2);
      sum += v0.dot(cross);
    }
  } else {
    for (let i = 0; i < pos.count; i += 3) {
      v0.fromBufferAttribute(pos, i);
      v1.fromBufferAttribute(pos, i + 1);
      v2.fromBufferAttribute(pos, i + 2);
      cross.crossVectors(v1, v2);
      sum += v0.dot(cross);
    }
  }
  return Math.abs(sum) / 6;
}

export class Viewer {
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  labels: CSS2DRenderer;
  controls: OrbitControls;
  model: THREE.Group | null = null;
  meshes: THREE.Mesh[] = [];
  mode: Mode = 'select';
  selected: THREE.Mesh | null = null;
  onPick: (h: Hit | null) => void = () => {};
  /** Text of the newest measurement or a prompt for the next tap; null when cleared. */
  onMeasure: (text: string | null) => void = () => {};
  /** Fired whenever turntable toggles (including auto-pause when the user grabs OrbitControls). */
  onTurntableChange: (active: boolean) => void = () => {};
  measure = new MeasureTool();

  private pivot = new THREE.Group(); // holds the model, rotated so CAD Z-up shows upright
  private explodeBase = new Map<THREE.Object3D, { pos: THREE.Vector3; dirs: Record<ExplodeMode, THREE.Vector3> }>();
  private explodeMode: ExplodeMode = 'radial';
  private section = new THREE.Plane(new THREE.Vector3(0, 0, -1), 0);
  private sectionOn = false;
  private sectionPlane: THREE.Group;
  private grid: THREE.GridHelper;
  private edgeLines: THREE.LineSegments[] = [];
  private edgesOn = false;
  private wireframeOn = false;
  private finish: Finish = 'white';
  private turntableOn = false;
  size = 100;

  // Smooth camera transition state (canceled immediately if the user grabs orbit/zoom)
  private anim: {
    t0: number;
    dur: number;
    p0: THREE.Vector3;
    p1: THREE.Vector3;
    tStart: THREE.Vector3;
    tEnd: THREE.Vector3;
  } | null = null;

  constructor(private el: HTMLElement) {
    this.measure.onResult = (t) => this.onMeasure(t);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.localClippingEnabled = true;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.02;
    el.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    el.appendChild(this.labels.domElement);

    // Transparent clear so CSS radial studio gradient shows seamlessly behind the model
    this.renderer.setClearColor(0x000000, 0);

    const pm = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pm.fromScene(new RoomEnvironment(), 0.04).texture;
    pm.dispose();

    // 3-point industrial-design studio lighting (warm key, cool fill, crisp rim)
    const key = new THREE.DirectionalLight(0xfffaf0, 1.35);
    key.position.set(1.4, 2.2, 1.6);
    const fill = new THREE.DirectionalLight(0xdbeafe, 0.55);
    fill.position.set(-1.8, 0.9, -0.8);
    const rim = new THREE.DirectionalLight(0xfef3c7, 0.45);
    rim.position.set(0.3, -1.2, -1.8);
    const hemi = new THREE.HemisphereLight(0xf8fafc, 0x1e293b, 0.52);
    this.scene.add(key, fill, rim, hemi);

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 10000);
    this.camera.position.set(200, 160, 220);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('start', () => {
      this.anim = null;
      if (this.turntableOn) {
        this.turntableOn = false;
        this.onTurntableChange(false);
      }
    });

    this.grid = new THREE.GridHelper(400, 40, 0x333a45, 0x1f242c);
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity = 0.65;
    this.sectionPlane = this.makeSectionPlane();
    this.scene.add(this.grid, this.pivot, this.measure.group, this.sectionPlane);

    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
    this.bindPointer();
    this.renderer.setAnimationLoop(() => {
      if (this.anim) {
        const u = Math.min(1, (performance.now() - this.anim.t0) / this.anim.dur);
        const e = 1 - Math.pow(1 - u, 3); // cubic ease-out
        this.camera.position.lerpVectors(this.anim.p0, this.anim.p1, e);
        this.controls.target.lerpVectors(this.anim.tStart, this.anim.tEnd, e);
        if (u >= 1) this.anim = null;
      } else if (this.turntableOn && this.model) {
        const off = this.camera.position.clone().sub(this.controls.target);
        off.applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.0045);
        this.camera.position.copy(this.controls.target).add(off);
      }
      this.controls.update();
      this.measure.update();
      this.renderer.render(this.scene, this.camera);
      this.labels.render(this.scene, this.camera);
    });
  }

  resize() {
    const w = this.el.clientWidth, h = this.el.clientHeight;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / Math.max(h, 1);
    this.camera.updateProjectionMatrix();
  }

  private disposeModel() {
    if (!this.model) return;
    this.clearPins();
    for (const l of this.edgeLines) {
      l.parent?.remove(l);
      l.geometry.dispose();
      (l.material as THREE.Material).dispose();
    }
    this.edgeLines = [];
    const seenGeo = new Set<THREE.BufferGeometry>();
    const seenMat = new Set<THREE.Material>();
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      if (m.geometry && !seenGeo.has(m.geometry)) { seenGeo.add(m.geometry); m.geometry.dispose(); }
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mt of mats) if (mt && !seenMat.has(mt)) { seenMat.add(mt); mt.dispose(); }
    });
    this.pivot.remove(this.model);
    this.model = null;
    this.meshes = [];
    this.selected = null;
  }

  setModel(root: THREE.Group, upAxis: 'y' | 'z') {
    this.disposeModel();
    this.clearMeasure();
    this.anim = null;
    this.model = root;
    this.pivot.position.set(0, 0, 0);
    this.pivot.rotation.set(upAxis === 'z' ? -Math.PI / 2 : 0, 0, 0);
    this.pivot.add(root);
    this.measure.toCad.copy(this.pivot.quaternion).invert();
    this.meshes = [];

    let i = 0;
    const creased = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const modifier = m.userData.kind === 'modifier';
      if (!m.userData.creased) {
        const g = m.geometry;
        if (!creased.has(g)) creased.set(g, toCreasedNormals(g, THREE.MathUtils.degToRad(30)));
        m.geometry = creased.get(g)!;
        m.userData.creased = true;
      }
      const palColor = modifier ? 0xff5050 : PALETTE[i++ % PALETTE.length];
      m.userData.paletteColor = palColor;
      m.material = new THREE.MeshStandardMaterial({
        color: palColor,
        metalness: 0.05,
        roughness: 0.48,
        side: THREE.DoubleSide,
        transparent: modifier,
        opacity: modifier ? 0.25 : 1,
        depthWrite: !modifier,
        wireframe: this.wireframeOn && !modifier,
        clippingPlanes: [this.section],
        clipShadows: true,
      });
      m.userData.baseColor = palColor;
      m.userData.part = partPath(m, root);
      this.meshes.push(m);
    });

    // Apply current finish (auto-use palette for multi-body assemblies if finish is palette, otherwise apply finish)
    this.applyFinish();
    if (this.edgesOn) this.buildEdges();

    // glTF in metres -> show in mm so all tools read in mm
    const box0 = new THREE.Box3().setFromObject(root);
    if (upAxis === 'y' && box0.getSize(new THREE.Vector3()).length() < 5) root.scale.setScalar(1000);

    this.pivot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.pivot);
    const c = box.getCenter(new THREE.Vector3());
    this.pivot.position.y -= box.min.y; // seat cleanly on the studio floor
    this.pivot.updateMatrixWorld(true);

    // Center the studio grid directly underneath the loaded part!
    this.grid.position.set(c.x, 0, c.z);

    this.computeExplode();
    this.setSection(null, 0);
    this.fit(undefined, false);
    this.measure.markerSize = this.size * 0.005;
  }

  /** Compute live bounding box, triangle count, volume (cm3), and estimated PETG mass (g). */
  stats(): ModelStats {
    if (!this.model || !this.meshes.length) {
      return { size: [0, 0, 0], tris: 0, bodies: 0, volumeCm3: 0, petgGrams: 0 };
    }
    const box = this.bbox();
    const s = box.getSize(new THREE.Vector3());
    let tris = 0;
    let volMm3 = 0;
    const scale = this.model.scale.x || 1;
    const s3 = scale * scale * scale;
    for (const m of this.meshes) {
      if (m.userData.kind === 'modifier') continue;
      const g = m.geometry;
      tris += (g.index ? g.index.count : g.attributes.position.count) / 3;
      volMm3 += signedVolumeMm3(g) * s3;
    }
    const volumeCm3 = volMm3 / 1000;
    return {
      size: [s.x, s.y, s.z],
      tris: Math.round(tris),
      bodies: this.meshes.filter((m) => m.userData.kind !== 'modifier').length,
      volumeCm3,
      petgGrams: volumeCm3 * 1.27,
    };
  }

  // ---------- studio display options ----------
  setFinish(f: Finish) {
    this.finish = f;
    this.applyFinish();
  }
  getFinish(): Finish { return this.finish; }

  private applyFinish() {
    for (const m of this.meshes) {
      if (m.userData.kind === 'modifier') continue;
      const mat = m.material as THREE.MeshStandardMaterial;
      let baseHex: number;
      if (this.finish === 'palette') {
        baseHex = m.userData.paletteColor as number;
        mat.roughness = 0.50;
        mat.metalness = 0.05;
      } else {
        const spec = FINISH_SPEC[this.finish];
        baseHex = spec.color;
        mat.roughness = spec.roughness;
        mat.metalness = spec.metalness;
      }
      m.userData.baseColor = baseHex;
      if (!mat.vertexColors) mat.color.setHex(baseHex);
      mat.needsUpdate = true;
    }
    // Re-tint crease edges so they contrast cleanly against both white and black PETG
    const edgeHex = this.finish === 'black' ? 0x9ca3af : 0x111827;
    const edgeOp = this.finish === 'black' ? 0.24 : 0.22;
    for (const l of this.edgeLines) {
      const lm = l.material as THREE.LineBasicMaterial;
      lm.color.setHex(edgeHex);
      lm.opacity = edgeOp;
    }
  }

  private buildEdges() {
    for (const l of this.edgeLines) {
      l.parent?.remove(l);
      l.geometry.dispose();
      (l.material as THREE.Material).dispose();
    }
    this.edgeLines = [];
    const edgeHex = this.finish === 'black' ? 0x9ca3af : 0x111827;
    const edgeOp = this.finish === 'black' ? 0.24 : 0.22;
    for (const m of this.meshes) {
      if (m.userData.kind === 'modifier') continue;
      const eg = new THREE.EdgesGeometry(m.geometry, 32);
      const lm = new THREE.LineBasicMaterial({
        color: edgeHex,
        transparent: true,
        opacity: edgeOp,
        clippingPlanes: [this.section],
      });
      const segs = new THREE.LineSegments(eg, lm);
      segs.userData.isEdgeOverlay = true;
      segs.raycast = () => {}; // never intercept clicks
      m.add(segs);
      this.edgeLines.push(segs);
    }
  }

  setEdgesVisible(v: boolean) {
    this.edgesOn = v;
    if (v && !this.edgeLines.length && this.meshes.length) this.buildEdges();
    for (const l of this.edgeLines) l.visible = v;
  }

  setWireframe(v: boolean) {
    this.wireframeOn = v;
    for (const m of this.meshes) {
      if (m.userData.kind === 'modifier') continue;
      (m.material as THREE.MeshStandardMaterial).wireframe = v;
    }
  }

  setGridVisible(v: boolean) { this.grid.visible = v; }
  setTurntable(v: boolean) {
    if (this.turntableOn === v) return;
    this.turntableOn = v;
    this.onTurntableChange(v);
  }
  isTurntable() { return this.turntableOn; }
  hasExplodable() { return this.explodeBase.size > 0; }

  /** Offset the viewer applies to seat the model on the grid; print checks subtract it. */
  frameOffset(): THREE.Vector3 {
    const o = this.pivot.position.clone();
    const rc = this.model?.userData.recenter as number[] | undefined;
    if (rc) o.sub(new THREE.Vector3(rc[0], rc[1], rc[2]).applyEuler(this.pivot.rotation));
    return o;
  }

  private bbox() {
    const box = new THREE.Box3();
    for (const m of this.meshes) {
      if (!m.visible) continue;
      box.expandByObject(m);
    }
    if (box.isEmpty()) return new THREE.Box3().setFromObject(this.pivot);
    return box;
  }

  private flyTo(pos: THREE.Vector3, target: THREE.Vector3, animate = true) {
    if (!animate) {
      this.anim = null;
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.controls.update();
      return;
    }
    this.anim = {
      t0: performance.now(),
      dur: 340,
      p0: this.camera.position.clone(),
      p1: pos.clone(),
      tStart: this.controls.target.clone(),
      tEnd: target.clone(),
    };
  }

  fit(dir = new THREE.Vector3(1, 0.72, 1.15), animate = true) {
    const box = this.bbox();
    const c = box.getCenter(new THREE.Vector3());
    const r = box.getSize(new THREE.Vector3()).length() / 2 || 50;
    this.size = r * 2;
    const vHalf = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const half = Math.min(vHalf, Math.atan(Math.tan(vHalf) * this.camera.aspect));
    const dist = (r / Math.sin(half)) * 1.12;
    const targetPos = c.clone().add(dir.clone().normalize().multiplyScalar(dist));
    this.camera.near = Math.max(0.05, dist / 120);
    this.camera.far = Math.max(2000, dist * 24);
    this.camera.updateProjectionMatrix();
    this.grid.scale.setScalar(Math.max(0.6, (r * 3.8) / 400));
    this.flyTo(targetPos, c, animate);
  }

  view(name: string) {
    const d: Record<string, [number, number, number]> = {
      front: [0, 0, 1],
      back: [0, 0, -1],
      left: [-1, 0, 0],
      right: [1, 0, 0],
      top: [0, 1, 0.0001],
      bottom: [0, -1, 0.0001],
      iso: [1, 0.72, 1.15],
    };
    const v = d[name];
    if (v) this.fit(new THREE.Vector3(...v), true);
  }

  focus(world: THREE.Vector3) {
    const off = this.camera.position.clone().sub(this.controls.target);
    const len = Math.max(this.size * 0.45, Math.min(off.length() * 0.65, this.size * 1.1));
    off.normalize().multiplyScalar(len);
    this.flyTo(world.clone().add(off), world, true);
  }

  // ---------- explode ----------
  private computeExplode() {
    this.explodeBase.clear();
    if (!this.model) return;
    const movers: { m: THREE.Object3D; center: THREE.Vector3 }[] = [];
    const visit = (o: THREE.Object3D) => {
      const kids = o.children.filter((k) => k.type !== 'Object2D' && !(k as any).isCSS2DObject && !k.userData.isEdgeOverlay);
      if (kids.length > 1) {
        const center = new THREE.Box3().setFromObject(o).getCenter(new THREE.Vector3());
        for (const m of kids) movers.push({ m, center });
      }
      for (const k of kids) visit(k);
    };
    visit(this.model);
    const axes: Record<'x' | 'y' | 'z', THREE.Vector3> = {
      x: new THREE.Vector3(1, 0, 0).applyQuaternion(this.pivot.quaternion),
      y: new THREE.Vector3(0, 1, 0).applyQuaternion(this.pivot.quaternion),
      z: new THREE.Vector3(0, 0, 1).applyQuaternion(this.pivot.quaternion),
    };
    for (const { m, center } of movers) {
      const c = new THREE.Box3().setFromObject(m).getCenter(new THREE.Vector3());
      const offset = c.sub(center);
      const inv = new THREE.Matrix4().copy(m.parent!.matrixWorld).invert();
      const scale = m.parent!.getWorldScale(new THREE.Vector3()).x;
      const toLocal = (w: THREE.Vector3) => w.clone().transformDirection(inv).multiplyScalar(w.length() / scale);
      const radial = offset.clone();
      if (radial.lengthSq() < 1e-6) radial.set(0, 1, 0).multiplyScalar(0.001);
      const along = (a: THREE.Vector3) => a.clone().multiplyScalar(offset.dot(a));
      this.explodeBase.set(m, {
        pos: m.position.clone(),
        dirs: { radial: toLocal(radial), x: toLocal(along(axes.x)), y: toLocal(along(axes.y)), z: toLocal(along(axes.z)) },
      });
    }
  }

  setExplode(f: number, mode: ExplodeMode = this.explodeMode) {
    this.explodeMode = mode;
    for (const [o, b] of this.explodeBase) o.position.copy(b.pos).addScaledVector(b.dirs[mode], f);
  }

  // ---------- section ----------
  setSection(axis: 'x' | 'y' | 'z' | null, t: number, flip = false): SectionInfo {
    this.sectionOn = !!axis;
    this.sectionPlane.visible = !!axis;
    if (!axis) { this.section.set(new THREE.Vector3(0, -1, 0), 1e9); return null; }
    const box = this.bbox();
    const dir = new THREE.Vector3(axis === 'x' ? 1 : 0, axis === 'y' ? 1 : 0, axis === 'z' ? 1 : 0).applyQuaternion(this.pivot.quaternion);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < 8; i++) {
      const d = new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).dot(dir);
      lo = Math.min(lo, d); hi = Math.max(hi, d);
    }
    const at = lo + (hi - lo) * t;
    this.section.setFromNormalAndCoplanarPoint(dir.clone().multiplyScalar(flip ? 1 : -1), dir.clone().multiplyScalar(at));
    const p = this.sectionPlane;
    const c = box.getCenter(new THREE.Vector3());
    const proj = c.clone().addScaledVector(dir, at - c.dot(dir));
    p.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
    p.position.copy(proj);
    p.scale.setScalar(Math.max(1, box.getSize(new THREE.Vector3()).length() * 0.72));
    return { at: at - lo, span: hi - lo };
  }

  private makeSectionPlane() {
    const g = new THREE.Group();
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.08, side: THREE.DoubleSide, depthWrite: false }),
    );
    const edge = new THREE.LineSegments(new THREE.EdgesGeometry(quad.geometry), new THREE.LineBasicMaterial({ color: 0xf59e0b, transparent: true, opacity: 0.55 }));
    g.add(quad, edge);
    g.visible = false;
    return g;
  }

  // ---------- visibility / selection ----------
  setVisible(mesh: THREE.Mesh, v: boolean) { mesh.visible = v; }
  isolate(mesh: THREE.Mesh | null) { for (const m of this.meshes) m.visible = !mesh || m === mesh; }
  showModifiers(v: boolean) { for (const m of this.meshes) if (m.userData.kind === 'modifier') m.visible = v; }

  select(mesh: THREE.Mesh | null) {
    if (this.selected) (this.selected.material as THREE.MeshStandardMaterial).emissive.setHex(0x000000);
    this.selected = mesh;
    if (mesh) (mesh.material as THREE.MeshStandardMaterial).emissive.setHex(0x3a2406);
  }

  // ---------- picking ----------
  private ray = new THREE.Raycaster();
  raycast(ev: PointerEvent): Hit | null {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(ndc, this.camera);
    const hits = this.ray.intersectObjects(this.meshes.filter((m) => m.visible), false)
      .filter((h) => !this.sectionOn || this.section.distanceToPoint(h.point) >= 0)
      .filter((h) => (h.object as THREE.Mesh).userData.kind !== 'modifier' || this.meshes.every((m) => m.userData.kind === 'modifier' || !m.visible));
    const h = hits[0];
    if (!h) return null;
    const mesh = h.object as THREE.Mesh;
    const local = mesh.worldToLocal(h.point.clone());
    const normal = h.face ? h.face.normal.clone() : new THREE.Vector3(0, 0, 1);
    return { mesh, part: mesh.userData.part, local, normal, world: h.point.clone(), snapped: this.mode === 'measure' ? this.snap(h, ndc) : undefined };
  }

  private snap(h: THREE.Intersection, ndc: THREE.Vector2): THREE.Vector3 | undefined {
    if (!h.face) return undefined;
    const r = this.renderer.domElement.getBoundingClientRect();
    const mesh = h.object as THREE.Mesh;
    const pos = mesh.geometry.attributes.position;
    let best: THREE.Vector3 | undefined, bestPx = 14;
    for (const i of [h.face.a, h.face.b, h.face.c]) {
      const w = new THREE.Vector3().fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      const p = w.clone().project(this.camera);
      const px = Math.hypot((p.x - ndc.x) * r.width / 2, (p.y - ndc.y) * r.height / 2);
      if (px < bestPx) { bestPx = px; best = w; }
    }
    return best;
  }

  private bindPointer() {
    const el = this.renderer.domElement;
    let down: { x: number; y: number; t: number } | null = null;
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
    el.addEventListener('pointerup', (e) => {
      if (!down) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (moved > 6) return;
      const hit = this.raycast(e);
      if (this.mode === 'measure') { this.measure.add(hit); return; }
      this.onPick(hit);
    });
  }

  // ---------- measure ----------
  clearMeasure() { this.measure.clear(); }

  // ---------- pins (wrapper anchor pattern: CSS2DRenderer owns .pin-anchor transform, child .pin never fights it!) ----------
  private pins = new Map<string, { obj: CSS2DObject; btn: HTMLButtonElement }>();

  clearPins() {
    for (const p of this.pins.values()) {
      p.obj.parent?.remove(p.obj);
      p.obj.element.remove();
    }
    this.pins.clear();
  }

  addPin(id: string, label: string, part: string, local: [number, number, number], cls: string, onClick: () => void): boolean {
    const mesh = this.meshes.find((m) => m.userData.part === part);
    if (!mesh) return false;
    // Neutral wrapper owned 100% by CSS2DRenderer's inline transform — never styled with CSS transform/animation
    const anchor = document.createElement('div');
    anchor.className = cls === 'draft' ? 'pin-anchor pin-front' : 'pin-anchor';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `pin ${cls}`;
    btn.innerHTML = `<span class="pin-badge">${label}</span><span class="pin-stem"></span><span class="pin-dot"></span>`;
    btn.addEventListener('pointerdown', (e) => e.stopPropagation());
    btn.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    anchor.appendChild(btn);

    const obj = new CSS2DObject(anchor);
    obj.position.set(...local);
    mesh.add(obj);
    this.pins.set(id, { obj, btn });
    return true;
  }

  pinWorld(id: string): THREE.Vector3 | null {
    const p = this.pins.get(id);
    return p ? p.obj.getWorldPosition(new THREE.Vector3()) : null;
  }

  highlightPin(id: string | null) {
    for (const [k, p] of this.pins) {
      const on = k === id;
      p.btn.classList.toggle('active', on);
      p.obj.element.classList.toggle('pin-front', on || p.btn.classList.contains('hovered') || k === 'draft');
    }
  }

  hoverPin(id: string | null) {
    for (const [k, p] of this.pins) {
      const on = k === id;
      p.btn.classList.toggle('hovered', on);
      p.obj.element.classList.toggle('pin-front', on || p.btn.classList.contains('active') || k === 'draft');
    }
  }

  screenshot(): string {
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL('image/png');
  }
}
