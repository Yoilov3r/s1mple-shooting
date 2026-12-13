// 枪械系统：多武器模型 + 双手持握 + 射击动画 + 后坐力
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { state } from './state.js';
import { addRecoilKick } from './controls.js';

// --- 武器配置 -----------------------------------------------------------
// 姿态为相机局部坐标；后坐力为冲量参数
export const WEAPONS = {
  pistol: {
    id: 'pistol',
    label: 'M1911 手枪',
    auto: false,
    fireInterval: 0,
    length: 0.26,
    pose: { pos: [0.170, -0.152, -0.470], rot: [-0.08, 0.30, -0.040] },
    realPose: { pos: [0.160, -0.140, -0.430], rot: [-0.06, 0.27, -0.035] },
    muzzle: [0.140, -0.126, -0.600],
    recoil: {
      casual: { kickBackZ: 0.016, risePitch: 0.085, swayYaw: 0.016, rollSpin: 0.012,
                aimPitch: 0, aimYaw: 0, dampingPos: 20, dampingRot: 28, boltBack: 0.012, boltRecover: 34 },
      real:   { kickBackZ: 0.052, risePitch: 0.30, swayYaw: 0.045, rollSpin: 0.05,
                aimPitch: 0.028, aimYaw: 0.012, dampingPos: 13, dampingRot: 17, boltBack: 0.03, boltRecover: 26 },
    },
  },
  ak47: {
    id: 'ak47',
    label: 'AK47 突击步枪',
    auto: true,
    fireInterval: 0.1,      // 600 发/分
    length: 0.62,
    pose: { pos: [0.190, -0.225, -0.600], rot: [-0.030, 0.10, -0.020] },
    realPose: { pos: [0.183, -0.214, -0.565], rot: [-0.025, 0.095, -0.018] },
    muzzle: [0.218, -0.225, -0.905],
    recoil: {
      casual: { kickBackZ: 0.018, risePitch: 0.075, swayYaw: 0.02, rollSpin: 0.014,
                aimPitch: 0, aimYaw: 0, dampingPos: 19, dampingRot: 26, boltBack: 0, boltRecover: 30 },
      real:   { kickBackZ: 0.04, risePitch: 0.20, swayYaw: 0.05, rollSpin: 0.055,
                aimPitch: 0.013, aimYaw: 0.01, dampingPos: 15, dampingRot: 20, boltBack: 0, boltRecover: 30 },
    },
  },
};

const PISTOL_URL = 'assets/models/service-pistol.glb';

let loadPromise = null;
let envTexture = null;

const gun = {
  kind: 'pistol',
  cfg: WEAPONS.pistol,
  root: null,
  model: null,
  bolt: null,
  boltRestZ: 0,
  posOffset: new THREE.Vector3(),
  rotOffset: new THREE.Euler(),
  boltOffset: 0,
  breath: 0,
};

// --- 通用资源 -----------------------------------------------------------

function loadPistol() {
  if (loadPromise) return loadPromise;
  loadPromise = new Promise(resolve => {
    new GLTFLoader().load(PISTOL_URL, gltf => resolve(gltf), undefined,
      err => { console.warn('[gun] 手枪模型加载失败：', err); resolve(null); });
  });
  return loadPromise;
}

function getEnvTexture(renderer) {
  if (envTexture || !renderer) return envTexture;

  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createLinearGradient(0, 0, 0, 64);
  grad.addColorStop(0.0, '#ffffff');
  grad.addColorStop(0.42, '#e8eef6');
  grad.addColorStop(0.52, '#8e98a6');
  grad.addColorStop(0.72, '#4a525d');
  grad.addColorStop(1.0, '#14181d');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 64);

  const equirect = new THREE.CanvasTexture(canvas);
  equirect.mapping = THREE.EquirectangularReflectionMapping;
  equirect.colorSpace = THREE.SRGBColorSpace;

  const pmrem = new THREE.PMREMGenerator(renderer);
  envTexture = pmrem.fromEquirectangular(equirect).texture;
  pmrem.dispose();
  equirect.dispose();
  return envTexture;
}

function enhanceMaterials(root, env, opts = {}) {
  const boost = opts.boost !== false;
  const map = new Map();
  root.traverse(obj => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) continue;
      const clone = map.get(mat.uuid);
      if (clone) { obj.material = Array.isArray(obj.material) ? obj.material.map(m => m === mat ? clone : m) : clone; continue; }
      const m = mat;
      map.set(mat.uuid, m);
      if (boost && m.color) {
        const lum = 0.2126 * m.color.r + 0.7152 * m.color.g + 0.0722 * m.color.b;
        if (lum < 0.19) m.color.multiplyScalar(Math.min(2.2, 0.19 / Math.max(lum, 0.02)));
      }
      if ('metalness' in m) m.metalness = Math.min(m.metalness, 0.80);
      if ('roughness' in m) m.roughness = Math.min(Math.max(m.roughness, 0.3), 0.68);
      if (env) { m.envMap = env; m.envMapIntensity = opts.envIntensity ?? 1.15; }
      m.needsUpdate = true;
    }
  });
}

// 归一化：长度缩放到 targetLength，包围盒中心归零，枪口朝 -Z
// 内部子节点保持原始朝向（+Z 为枪口），手部按此坐标系挂载
function normalize(root, targetLength) {
  root.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  root.scale.multiplyScalar(targetLength / Math.max(size.z, 1e-4));

  root.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(root);
  root.position.sub(box.getCenter(new THREE.Vector3()));

  root.rotation.set(0, Math.PI, 0);
  return root;
}

// --- 几何辅助 -----------------------------------------------------------

// 圆角长方体：避免纯方块带来的“积木感”
function roundedBoxGeo(w, h, d, r = 0.004) {
  const bevel = Math.min(r * 0.85, Math.min(w, h, d) * 0.3, 0.008);
  const w2 = Math.max(1e-4, w - bevel * 2);
  const h2 = Math.max(1e-4, h - bevel * 2);
  const d2 = Math.max(1e-4, d - bevel * 2);
  const rr = Math.max(1e-5, Math.min(r, Math.min(w2, h2) / 2 - 1e-5));

  const shape = new THREE.Shape();
  const x0 = -w2 / 2, y0 = -h2 / 2;
  shape.moveTo(x0 + rr, y0);
  shape.lineTo(x0 + w2 - rr, y0);
  shape.quadraticCurveTo(x0 + w2, y0, x0 + w2, y0 + rr);
  shape.lineTo(x0 + w2, y0 + h2 - rr);
  shape.quadraticCurveTo(x0 + w2, y0 + h2, x0 + w2 - rr, y0 + h2);
  shape.lineTo(x0 + rr, y0 + h2);
  shape.quadraticCurveTo(x0, y0 + h2, x0, y0 + h2 - rr);
  shape.lineTo(x0, y0 + rr);
  shape.quadraticCurveTo(x0, y0, x0 + rr, y0);

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: d2,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: bevel,
    bevelThickness: bevel,
    curveSegments: 3,
  });
  geo.translate(0, 0, -d2 / 2);
  geo.computeVertexNormals();
  return geo;
}

function addRBox(parent, mat, w, h, d, x, y, z, rx = 0, ry = 0, rz = 0, r = 0.004) {
  const m = new THREE.Mesh(roundedBoxGeo(w, h, d, r), mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  parent.add(m);
  return m;
}

// 侧剖轮廓挤出：枪托、护木这类零件用真实侧面轮廓，避免“积木”感
function profileGeo(points, depth, bevel = 0.003) {
  const shape = new THREE.Shape();
  shape.setFromPoints(points.map(([z, y]) => new THREE.Vector2(z, y)));
  shape.closePath();
  const d = Math.max(0.001, depth - bevel * 2);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: d,
    bevelEnabled: true,
    bevelSegments: 2,
    steps: 1,
    bevelSize: bevel,
    bevelThickness: bevel,
    curveSegments: 3,
  });
  geo.rotateY(-Math.PI / 2);
  geo.translate(d / 2, 0, 0);
  geo.computeVertexNormals();
  return geo;
}

function addCyl(parent, mat, rTop, rBot, len, x, y, z, rx = Math.PI / 2, ry = 0, rz = 0) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, len, 16), mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  parent.add(m);
  return m;
}

// --- 手部 ---------------------------------------------------------------
// 局部坐标系：原点在“握把轴线”中心，+Y 沿握把向上，+Z 朝枪口，+X 手背方向
// 结构：手背板 + 四根真正绕握把弯曲的手指 + 拇指 + 掌根 + 小臂
// 注意：全部尺寸都用米，调用方需把模型归一化产生的缩放除掉

const SKIN_COLOR = 0xb37c5e;
const SLEEVE_COLOR = 0x2b3037;

// 手指：沿椭圆绕握把包一圈（3 个指节用平滑曲线近似）
function buildFinger(mat, y, rx, rz, tubeR, from, to) {
  const pts = [];
  const steps = 5;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = from + (to - from) * t;
    // 指尖略微收紧，读起来更像“屈指”而不是橡皮筋
    const shrink = 1 - 0.10 * t * t;
    pts.push(new THREE.Vector3(
      Math.cos(a) * rx * shrink,
      y - 0.0016 * t,
      Math.sin(a) * rz * shrink
    ));
  }
  const curve = new THREE.CatmullRomCurve3(pts);
  const segs = 14;
  const geo = new THREE.TubeGeometry(curve, segs, tubeR, 8, false);
  const mesh = new THREE.Mesh(geo, mat);

  const group = new THREE.Group();
  group.add(mesh);

  // 指节球 + 指尖球，补住管口，同时勾出关节起伏
  const p0 = curve.getPoint(0);
  const p1 = curve.getPoint(0.42);
  const p2 = curve.getPoint(1);
  for (const [p, s] of [[p0, 1.06], [p1, 1.02], [p2, 0.9]]) {
    const ball = new THREE.Mesh(new THREE.SphereGeometry(tubeR * s, 10, 8), mat);
    ball.position.copy(p);
    group.add(ball);
  }
  return group;
}

function buildArm(start, dir, len, r1 = 0.042, r2 = 0.028) {
  const g = new THREE.Group();
  const skin = skinMaterial();
  const cloth = new THREE.MeshStandardMaterial({
    color: SLEEVE_COLOR, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide,
  });
  const d = dir.clone().normalize();

  // 小臂：裸露皮肤，靠近肘部一侧套深色袖子
  const forearm = new THREE.Mesh(new THREE.CylinderGeometry(r1, r2, len, 16), skin);
  forearm.position.copy(start).addScaledVector(d, len * 0.5);
  forearm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), d);
  g.add(forearm);

  const cuff = new THREE.Mesh(new THREE.CylinderGeometry(r1 * 1.07, r1 * 1.13, len * 0.55, 16), cloth);
  cuff.position.copy(start).addScaledVector(d, len * 0.72);
  cuff.quaternion.copy(forearm.quaternion);
  g.add(cuff);

  return g;
}

function skinMaterial() {
  return new THREE.MeshStandardMaterial({
    color: SKIN_COLOR, roughness: 0.62, metalness: 0.0, side: THREE.DoubleSide,
  });
}

// 按给定路径生成一根手指（用于扣扳机的食指）
function fingerFromPoints(mat, pts, r) {
  const curve = new THREE.CatmullRomCurve3(pts.map(p => new THREE.Vector3(p[0], p[1], p[2])));
  const group = new THREE.Group();
  group.add(new THREE.Mesh(new THREE.TubeGeometry(curve, 16, r, 10, false), mat));
  for (const [t, s] of [[0, 1.06], [0.5, 1.0], [1, 0.9]]) {
    const ball = new THREE.Mesh(new THREE.SphereGeometry(r * s, 10, 8), mat);
    ball.position.copy(curve.getPoint(t));
    group.add(ball);
  }
  return group;
}

/**
 * 一只握枪的手（CS:GO 风格：裸露皮肤、食指扣扳机、指节分明）
 * @param {object} o
 *   mirror  1 手背朝镜头 / -1 手指朝镜头
 *   scale   整体缩放（1 = 真实尺寸，单位米）
 *   gx/gz   被握住的握把半宽 / 半深
 *   trigger 是否让食指扣在扳机上
 *   reach   食指伸向扳机的长度
 *   arm     null 或 { dir:[x,y,z], len }
 *   thumb   是否加拇指
 */
function buildHand(o = {}) {
  const mirror = o.mirror ?? 1;
  const scale = o.scale ?? 1;
  const gx = o.gx ?? 0.016;
  const gz = o.gz ?? 0.028;
  const trigger = o.trigger === true;
  const reach = o.reach ?? 0.050;

  const root = new THREE.Group();
  const hand = new THREE.Group();
  hand.scale.set(mirror * scale, scale, scale);
  root.add(hand);

  const skin = skinMaterial();

  // 手背
  const backX = gx + 0.007;
  const back = new THREE.Mesh(roundedBoxGeo(0.026, 0.076, 0.036, 0.013), skin);
  back.position.set(backX, 0.001, -0.014);
  hand.add(back);

  // 手腕
  const wrist = new THREE.Mesh(roundedBoxGeo(0.028, 0.050, 0.040, 0.014), skin);
  wrist.position.set(backX - 0.004, -0.056, -0.016);
  hand.add(wrist);

  // 手指：贴着握把前方绕到另一侧
  const ys = [0.028, 0.0095, -0.009, -0.0275];
  const rs = [0.0098, 0.0104, 0.0099, 0.0089];
  const ends = [2.74, 2.96, 2.90, 2.68];
  for (let i = trigger ? 1 : 0; i < 4; i++) {
    const tr = rs[i];
    hand.add(buildFinger(skin, ys[i], gx + tr * 0.60, gz + tr * 0.58, tr, 0.34, ends[i]));
  }

  // 食指扣扳机
  if (trigger) {
    hand.add(fingerFromPoints(skin, [
      [gx + 0.010, 0.028, 0.004],
      [gx + 0.002, 0.032, 0.024],
      [0.004, 0.032, reach * 0.80],
      [-0.003, 0.027, reach],
    ], 0.0094));
  }

  // 指关节
  for (let i = 0; i < 4; i++) {
    const knuckle = new THREE.Mesh(new THREE.SphereGeometry(rs[i] * 1.1, 12, 10), skin);
    knuckle.position.set(backX + 0.004, ys[i] + 0.002, 0.000);
    knuckle.scale.set(0.85, 1.0, 1.0);
    hand.add(knuckle);
  }

  // 拇指
  if (o.thumb !== false) {
    const thumb = new THREE.Mesh(new THREE.CapsuleGeometry(0.0098, 0.030, 4, 12), skin);
    thumb.position.set(backX - 0.006, 0.026, 0.020);
    thumb.rotation.set(1.44, 0, -0.18);
    hand.add(thumb);

    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.0100, 12, 10), skin);
    tip.position.set(backX - 0.007, 0.033, 0.036);
    hand.add(tip);
  }

  // 掌根
  const heel = new THREE.Mesh(roundedBoxGeo(0.032, 0.042, 0.042, 0.015), skin);
  heel.position.set(backX - 0.002, -0.048, -0.008);
  hand.add(heel);

  // 小臂
  if (o.arm) {
    const start = new THREE.Vector3(0.002, -0.064, -0.026);
    const dir = new THREE.Vector3(...(o.arm.dir || [-0.30, -0.92, -0.34]));
    hand.add(buildArm(start, dir, o.arm.len ?? 0.26));
  }

  return root;
}

// --- 手枪 ---------------------------------------------------------------

async function buildPistol(renderer) {
  const gltf = await loadPistol();
  if (!gltf) return null;

  const model = gltf.scene.clone(true);
  model.traverse(o => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; } });
  enhanceMaterials(model, getEnvTexture(renderer), { boost: true, envIntensity: 1.1 });
  normalize(model, WEAPONS.pistol.length);

  let bolt = null;
  model.traverse(o => {
    if (o.name && /^slide\//i.test(o.name) && /gunmetal/i.test(o.name)) bolt = o;
  });

  // 归一化后模型自带缩放，手部要除掉它，保证尺寸是真实米制
  const inv = 1 / (model.scale.x || 1);

  // 右手（持枪手）：食指扣扳机
  const right = buildHand({
    mirror: 1, scale: inv * 1.04, gx: 0.016, gz: 0.028,
    trigger: true, reach: 0.046, thumb: true,
    arm: { dir: [-0.34, -0.90, -0.30], len: 0.26 },
  });
  right.name = 'rightHand';
  right.position.set(0, 0.044, -0.038);
  right.rotation.set(0.06, 0.12, -0.06);
  model.add(right);

  // 左手（支撑手）：托在持枪手下方，只露出下缘，避免糊成一团
  const left = buildHand({
    mirror: -1, scale: inv * 0.90, gx: 0.018, gz: 0.030, thumb: false,
  });
  left.name = 'leftHand';
  left.position.set(0.002, -0.014, -0.030);
  left.rotation.set(0.22, 0, 0.10);
  model.add(left);

  return { model, bolt };
}

// --- AK47（程序化建模）--------------------------------------------------

function akMaterials(env) {
  const mat = (color, rough, metal) => new THREE.MeshStandardMaterial({
    color, roughness: rough, metalness: metal,
    envMap: env || null, envMapIntensity: env ? 0.85 : 1,
  });
  return {
    body:    mat(0x22262b, 0.52, 0.62),   // 机匣：深蓝黑钢
    cover:   mat(0x1b1e22, 0.46, 0.70),   // 防尘盖
    steel:   mat(0x4a5058, 0.36, 0.88),   // 枪管/外露钢件
    darkSteel: mat(0x14161a, 0.44, 0.75), // 枪口/小件
    wood:    mat(0x6b3a1c, 0.58, 0.04),   // 木质
    woodDark: mat(0x54290f, 0.62, 0.03),
    polymer: mat(0x191b1f, 0.74, 0.06),   // 弹匣/握把
    brass:   mat(0x8a6a32, 0.42, 0.75),
  };
}

/**
 * 程序化 AK47：+Z 为枪口方向，y=0 为膛线高度
 * 参考真实尺寸（全长约 0.87m，这里按 0.78 建模后统一归一化）
 */
function buildAkModel(renderer) {
  const g = new THREE.Group();
  const M = akMaterials(getEnvTexture(renderer));

  // --- 机匣 ---
  addRBox(g, M.body, 0.038, 0.058, 0.152, 0, -0.011, -0.082, 0, 0, 0, 0.006);
  // 防尘盖（略窄，压在机匣顶部）
  addRBox(g, M.cover, 0.034, 0.026, 0.150, 0, 0.031, -0.086, 0, 0, 0, 0.008);
  // 防尘盖加强筋
  for (let i = 0; i < 3; i++) {
    addRBox(g, M.cover, 0.031, 0.005, 0.008, 0, 0.043, -0.132 + i * 0.040, 0, 0, 0, 0.002);
  }
  // 照门
  addRBox(g, M.darkSteel, 0.020, 0.004, 0.026, 0, 0.047, -0.146, 0, 0, 0, 0.0015);
  addRBox(g, M.darkSteel, 0.006, 0.010, 0.006, 0, 0.053, -0.150, 0, 0, 0, 0.0015);

  // --- 枪管组 ---
  addCyl(g, M.steel, 0.0086, 0.0086, 0.300, 0, 0, 0.185);
  addCyl(g, M.steel, 0.0074, 0.0074, 0.200, 0, 0.030, 0.150);
  // 枪管尾部台阶
  addCyl(g, M.darkSteel, 0.0115, 0.0115, 0.030, 0, 0, 0.052);

  // --- 护木（上下两片木质）---
  addRBox(g, M.wood, 0.042, 0.030, 0.150, 0, -0.017, 0.145, 0, 0, 0, 0.008);
  addRBox(g, M.wood, 0.034, 0.026, 0.128, 0, 0.029, 0.140, 0, 0, 0, 0.008);
  // 护木箍
  addRBox(g, M.darkSteel, 0.043, 0.048, 0.008, 0, 0.000, 0.072, 0, 0, 0, 0.002);
  addRBox(g, M.darkSteel, 0.043, 0.048, 0.008, 0, 0.000, 0.216, 0, 0, 0, 0.002);

  // --- 导气箍 / 准星座 ---
  addRBox(g, M.darkSteel, 0.026, 0.052, 0.024, 0, 0.014, 0.238, 0, 0, 0, 0.005);
  addRBox(g, M.darkSteel, 0.022, 0.050, 0.022, 0, 0.028, 0.300, 0, 0, 0, 0.005);
  addCyl(g, M.darkSteel, 0.0032, 0.0032, 0.024, 0, 0.058, 0.300, 0, 0, 0);
  // 准星护耳
  addRBox(g, M.darkSteel, 0.006, 0.026, 0.012, 0.009, 0.064, 0.300, 0.22, 0, 0, 0.002);
  addRBox(g, M.darkSteel, 0.006, 0.026, 0.012, -0.009, 0.064, 0.300, 0.22, 0, 0, 0.002);

  // --- 枪口制退器 ---
  addCyl(g, M.darkSteel, 0.0130, 0.0125, 0.050, 0, 0, 0.352);
  addCyl(g, M.darkSteel, 0.0145, 0.0145, 0.010, 0, 0, 0.330);

  // --- 弹匣（沿弧线弯下）---
  const mag = [
    [-0.062, 0.030, -0.10, 0.033, 0.046, 0.052],
    [-0.096, 0.041, -0.26, 0.032, 0.044, 0.050],
    [-0.128, 0.057, -0.42, 0.031, 0.042, 0.048],
    [-0.156, 0.079, -0.58, 0.030, 0.040, 0.046],
    [-0.178, 0.105, -0.74, 0.029, 0.036, 0.044],
  ];
  for (const [y, z, rx, w, h, d] of mag) {
    addRBox(g, M.polymer, w, h, d, 0, y, z, rx, 0, 0, 0.004);
  }
  addRBox(g, M.polymer, 0.030, 0.008, 0.046, 0, -0.193, 0.121, -0.80, 0, 0, 0.003);
  // 弹匣井
  addRBox(g, M.body, 0.034, 0.026, 0.056, 0, -0.045, 0.030, 0, 0, 0, 0.004);

  // --- 握把 ---
  addRBox(g, M.polymer, 0.030, 0.092, 0.044, 0, -0.070, -0.073, 0.30, 0, 0, 0.010);
  addRBox(g, M.polymer, 0.032, 0.010, 0.046, 0, -0.116, -0.085, 0.30, 0, 0, 0.004);

  // --- 扳机护圈 ---
  addRBox(g, M.darkSteel, 0.016, 0.006, 0.052, 0, -0.063, -0.014, 0, 0, 0, 0.002);
  addRBox(g, M.darkSteel, 0.016, 0.026, 0.006, 0, -0.050, 0.012, 0, 0, 0, 0.002);
  addRBox(g, M.steel, 0.007, 0.022, 0.008, 0, -0.042, -0.012, 0.18, 0, 0, 0.002);

  // --- 枪托（整体轮廓挤出，实心一体，而不是一节节的套筒）---
  const stockProfile = [
    [-0.150, 0.018],
    [-0.300, 0.006],
    [-0.386, -0.004],
    [-0.392, -0.092],
    [-0.336, -0.074],
    [-0.240, -0.046],
    [-0.150, -0.032],
  ];
  g.add(new THREE.Mesh(profileGeo(stockProfile, 0.036, 0.004), M.wood));

  // 托底板
  g.add(new THREE.Mesh(profileGeo([
    [-0.392, -0.003], [-0.405, -0.006], [-0.405, -0.095], [-0.392, -0.092],
  ], 0.038, 0.002), M.darkSteel));

  // 背带环
  addCyl(g, M.darkSteel, 0.006, 0.006, 0.004, 0.019, -0.030, -0.300, 0, 0, Math.PI / 2);

  // --- 右侧细节：快慢机 / 抛壳窗 ---
  addRBox(g, M.darkSteel, 0.003, 0.016, 0.062, -0.020, 0.002, -0.070, 0, 0, 0, 0.0015);
  addRBox(g, M.darkSteel, 0.003, 0.022, 0.008, -0.020, -0.006, -0.030, 0, 0, 0.4, 0.0015);
  addRBox(g, M.brass, 0.004, 0.012, 0.048, 0.019, 0.008, -0.060, 0, 0, 0, 0.001);

  // 拉机柄
  addCyl(g, M.steel, 0.0055, 0.0055, 0.040, -0.026, 0.022, -0.020, 0, 0, Math.PI / 2);

  normalize(g, WEAPONS.ak47.length);
  return { model: g, bolt: null };
}

function attachAkHands(model) {
  // 模型被归一化压到 0.62m（真枪 0.87m），手也要同比缩小，否则会显大
  const inv = 1 / (model.scale.x || 1);
  const hs = inv * 0.74;

  // 右手：握把（握把前倾 0.30rad，手随之倾斜）
  // 右手：握把（握把前倾 0.30rad，手随之倾斜），食指扣扳机
  const right = buildHand({
    mirror: 1, scale: hs, gx: 0.015, gz: 0.022,
    trigger: true, reach: 0.062, thumb: true,
    arm: { dir: [-0.34, -0.90, -0.30], len: 0.26 },
  });
  right.name = 'rightHand';
  right.position.set(0, -0.072, -0.074);
  right.rotation.set(0.30, 0, -0.03);
  model.add(right);

  // 左手：从下方托住护木，手指绕横向枪管
  const left = buildHand({
    mirror: 1, scale: hs * 0.98, gx: 0.021, gz: 0.019, thumb: false,
  });
  left.name = 'leftHand';
  left.position.set(0, -0.016, 0.148);
  left.rotation.set(-Math.PI / 2, 0, 0);
  model.add(left);

  // 左小臂：单独挂载，朝屏幕右下后方
  const larm = buildArm(
    new THREE.Vector3(0.004, -0.048, 0.150),
    new THREE.Vector3(0.36, -0.88, -0.32),
    0.26
  );
  larm.scale.setScalar(hs);
  model.add(larm);
}

// --- 构建 / 切换 --------------------------------------------------------

export async function createWeapon(kind, renderer) {
  const cfg = WEAPONS[kind] || WEAPONS.pistol;
  let built = null;

  if (cfg.id === 'ak47') {
    built = buildAkModel(renderer);
    attachAkHands(built.model);
  } else {
    built = await buildPistol(renderer);
    if (!built) return null;
  }

  const holder = new THREE.Group();
  holder.name = 'weapon';
  holder.add(built.model);

  // 近距离补光，让枪身轮廓分明（不要过亮，否则金属会发白像塑料）
  const key = new THREE.PointLight(0xffffff, 0.42, 1.5, 2);
  key.position.set(0.16, 0.16, 0.06);
  holder.add(key);
  const fill = new THREE.PointLight(0xdce6f2, 0.10, 1.2, 2);
  fill.position.set(-0.14, -0.16, 0.30);
  holder.add(fill);

  gun.kind = cfg.id;
  gun.cfg = cfg;
  gun.root = holder;
  gun.model = built.model;
  gun.bolt = built.bolt;
  gun.boltRestZ = built.bolt ? built.bolt.position.z : 0;
  gun.posOffset.set(0, 0, 0);
  gun.rotOffset.set(0, 0, 0);
  gun.boltOffset = 0;

  return holder;
}

export async function attachWeapon(camera, renderer) {
  const kind = state.weapon || 'pistol';
  const holder = await createWeapon(kind, renderer);
  if (!holder) return null;

  state.camera = camera;
  camera.add(holder);
  applyBasePose();
  return holder;
}

// 运行时换枪（大厅里选择武器时调用）
export async function setWeapon(kind, camera, renderer) {
  if (!WEAPONS[kind] || gun.kind === kind) return gun.root;
  const cam = camera || state.camera;
  if (!cam) return null;

  if (gun.root) {
    cam.remove(gun.root);
    gun.root.traverse(o => {
      if (o.isMesh) o.geometry.dispose();
    });
  }

  state.weapon = kind;
  const holder = await createWeapon(kind, cam);
  if (!holder) return null;
  cam.add(holder);
  applyBasePose();
  return holder;
}

function applyBasePose() {
  if (!gun.root) return;
  const p = state.realMode ? gun.cfg.realPose : gun.cfg.pose;
  gun.root.position.set(p.pos[0], p.pos[1], p.pos[2]);
  gun.root.rotation.set(p.rot[0], p.rot[1], p.rot[2]);
}

// --- 射击反馈 -----------------------------------------------------------

export function triggerRecoil() {
  const cfg = (state.realMode ? gun.cfg.recoil.real : gun.cfg.recoil.casual);

  gun.posOffset.z += cfg.kickBackZ;
  gun.posOffset.y -= cfg.kickBackZ * 0.3;
  gun.posOffset.x += (Math.random() - 0.5) * cfg.kickBackZ * 0.35;

  gun.rotOffset.x -= cfg.risePitch;
  gun.rotOffset.y += (Math.random() - 0.5) * cfg.swayYaw * 2;
  gun.rotOffset.z += (Math.random() - 0.5) * cfg.rollSpin * 2;

  gun.boltOffset = cfg.boltBack;

  // 真实模式：准心会被真的抬起来，需要自己压枪
  if (state.realMode) {
    addRecoilKick(cfg.aimPitch * (0.85 + Math.random() * 0.3),
      (Math.random() - 0.5) * cfg.aimYaw * 2);
  }
}

export function getMuzzle() {
  return gun.cfg.muzzle;
}

export function isAuto() {
  return gun.cfg.auto === true;
}

export function getFireInterval() {
  return gun.cfg.fireInterval;
}

// --- 每帧更新 -----------------------------------------------------------

export function updateWeapon(dt) {
  if (!gun.root) return;

  const cfg = state.realMode ? gun.cfg.recoil.real : gun.cfg.recoil.casual;
  const base = state.realMode ? gun.cfg.realPose : gun.cfg.pose;

  const dp = Math.exp(-cfg.dampingPos * dt);
  const dr = Math.exp(-cfg.dampingRot * dt);
  gun.posOffset.multiplyScalar(dp);
  gun.rotOffset.x *= dr;
  gun.rotOffset.y *= dr;
  gun.rotOffset.z *= dr;
  gun.boltOffset *= Math.exp(-cfg.boltRecover * dt);

  // 呼吸摆动，避免完全静止像贴图
  gun.breath += dt;
  const bx = Math.sin(gun.breath * 1.1 + 1.3) * 0.0012;
  const by = Math.sin(gun.breath * 1.6) * 0.0016;

  gun.root.position.set(
    base.pos[0] + gun.posOffset.x + bx,
    base.pos[1] + gun.posOffset.y + by,
    base.pos[2] + gun.posOffset.z
  );
  gun.root.rotation.set(
    base.rot[0] + gun.rotOffset.x,
    base.rot[1] + gun.rotOffset.y,
    base.rot[2] + gun.rotOffset.z
  );

  if (gun.bolt) gun.bolt.position.z = gun.boltRestZ + gun.boltOffset;
}
