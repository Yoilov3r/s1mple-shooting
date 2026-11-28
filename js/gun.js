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
    pose: { pos: [0.185, -0.155, -0.5], rot: [-0.1, 0.09, -0.05] },
    realPose: { pos: [0.17, -0.135, -0.44], rot: [-0.07, 0.075, -0.04] },
    muzzle: [0.155, -0.185, -0.66],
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
    length: 0.58,
    pose: { pos: [0.2, -0.235, -0.54], rot: [-0.06, 0.13, -0.04] },
    realPose: { pos: [0.19, -0.22, -0.5], rot: [-0.05, 0.12, -0.035] },
    muzzle: [0.09, -0.185, -0.92],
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

function enhanceMaterials(root, env) {
  const done = new Set();
  root.traverse(obj => {
    if (!obj.isMesh) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    mats.forEach(mat => {
      if (!mat || done.has(mat.uuid)) return;
      done.add(mat.uuid);
      if (mat.color) {
        const lum = 0.2126 * mat.color.r + 0.7152 * mat.color.g + 0.0722 * mat.color.b;
        if (lum < 0.19) mat.color.multiplyScalar(Math.min(2.6, 0.19 / Math.max(lum, 0.02)));
      }
      if ('metalness' in mat) mat.metalness = Math.min(mat.metalness, 0.82);
      if ('roughness' in mat) mat.roughness = Math.min(Math.max(mat.roughness, 0.3), 0.62);
      if (env) { mat.envMap = env; mat.envMapIntensity = 1.2; }
      mat.needsUpdate = true;
    });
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

// --- 手部模型 -----------------------------------------------------------
// 以「握把轴线」为局部原点建手：+Y 沿握把向上，-Z 朝向相机一侧
// 采用战术手套造型：拳头整体包住握把，背面用指缝/指节勾出结构

const GLOVE = 0x2b3038;
const GLOVE_LIGHT = 0x3c434d;
const SLEEVE = 0x39414c;

function roundedMass(mat, sx, sy, sz) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), mat);
  mesh.scale.set(sx, sy, sz);
  return mesh;
}

function makeMat(color, rough = 0.8, metal = 0) {
  return new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal });
}

/**
 * 一只握枪的手（局部原点 = 握把轴心）
 * @param {number} side +1 = 手背朝向相机；-1 = 手在另一侧
 * @param {object} opts { skipArm, fingerTop, radius }
 */
function buildHand(side, opts = {}) {
  const group = new THREE.Group();
  const glove = makeMat(GLOVE, 0.86);
  const gloveLight = makeMat(GLOVE_LIGHT, 0.8);
  const sleeve = makeMat(SLEEVE, 0.93);

  const R = opts.radius ?? 0.034;
  const k = R / 0.034;

  // 拳头主体：把握把整个包住
  const fist = roundedMass(glove, 0.031 * k, 0.048 * k, 0.032 * k);
  fist.position.set(side > 0 ? 0.004 : -0.004, 0, -0.006);
  group.add(fist);

  // 手腕/掌根：向下收窄
  const heel = roundedMass(glove, 0.027 * k, 0.026 * k, 0.029 * k);
  heel.position.set(0, -0.05 * k, -0.012);
  group.add(heel);

  // 背面指缝：三条横向暗缝，读作四根手指
  const top = opts.fingerTop ?? 0.03;
  for (let i = 0; i < 3; i++) {
    const crease = new THREE.Mesh(
      new THREE.BoxGeometry(0.024 * k, 0.003 * k, 0.0038 * k),
      makeMat(0x1b1f25, 0.95)
    );
    crease.position.set(0, (top - 0.02 * i) * k, -0.036 * k);
    group.add(crease);
  }

  // 指节：四颗小突起压在背面上缘
  for (let i = 0; i < 4; i++) {
    const kx = (-0.021 + i * 0.014) * k;
    const knuckle = roundedMass(glove, 0.0088 * k, 0.012 * k, 0.009 * k);
    knuckle.position.set(kx, (top + 0.012) * k, -0.028 * k);
    group.add(knuckle);
  }

  // 拇指：贴着握把上侧压过去，不向外支棱
  if (!opts.skipThumb) {
    const thumb = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.0098 * k, 0.026 * k, 4, 10),
      glove
    );
    thumb.position.set(side * 0.004, 0.03 * k, 0.026 * k);
    thumb.rotation.set(1.5, 0, -side * 0.12);
    group.add(thumb);
  }

  if (!opts.skipArm) {
    const wrist = new THREE.Vector3(0, -0.06 * k, -0.014);
    const dir = new THREE.Vector3(side * 0.12, -0.92, -0.36).normalize();
    group.add(buildArm(wrist, dir, 0.22));
  }

  return group;
}

// 小臂 + 袖口（方向必须朝下，不能指向相机，否则会糊成一大团）
function buildArm(wrist, dir, len) {
  const g = new THREE.Group();
  const sleeve = makeMat(SLEEVE, 0.93);

  const forearm = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.016, len, 12), sleeve);
  forearm.position.copy(wrist).addScaledVector(dir, len * 0.5);
  forearm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  g.add(forearm);

  const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.023, 0.026, 0.03, 12), sleeve);
  cuff.position.copy(wrist).addScaledVector(dir, 0.012);
  cuff.quaternion.copy(forearm.quaternion);
  g.add(cuff);

  return g;
}

// --- 手枪 ---------------------------------------------------------------

async function buildPistol(renderer) {
  const gltf = await loadPistol();
  if (!gltf) return null;

  const model = gltf.scene.clone(true);
  model.traverse(o => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; } });
  enhanceMaterials(model, getEnvTexture(renderer));
  normalize(model, WEAPONS.pistol.length);

  let bolt = null;
  model.traverse(o => {
    if (o.name && /^slide\//i.test(o.name) && /gunmetal/i.test(o.name)) bolt = o;
  });

  // 右手（主手）：握住握把
  const right = buildHand(-1, {});
  right.name = 'rightHand';
  right.position.set(0, 0.048, -0.040);
  model.add(right);

  // 左手（支撑手）：叠在下方，包住右手手指
  const left = buildHand(1, { radius: 0.035, skipThumb: true });
  left.name = 'leftHand';
  left.position.set(0.006, 0.014, -0.030);
  left.rotation.z = -0.18;
  model.add(left);

  return { model, bolt };
}

// --- AK47（程序化建模）--------------------------------------------------

function akMaterials() {
  return {
    metal: new THREE.MeshStandardMaterial({ color: 0x44484f, metalness: 0.78, roughness: 0.45 }),
    metalDark: new THREE.MeshStandardMaterial({ color: 0x2b2f35, metalness: 0.7, roughness: 0.5 }),
    steel: new THREE.MeshStandardMaterial({ color: 0x6a7078, metalness: 0.85, roughness: 0.35 }),
    wood: new THREE.MeshStandardMaterial({ color: 0x6b3a1e, metalness: 0.05, roughness: 0.66 }),
    polymer: new THREE.MeshStandardMaterial({ color: 0x24272b, metalness: 0.15, roughness: 0.62 }),
  };
}

function addBox(parent, mat, w, h, d, x, y, z, rx = 0, ry = 0, rz = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, ry, rz);
  parent.add(m);
  return m;
}

function addCyl(parent, mat, r1, r2, len, x, y, z, rx = Math.PI / 2) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(r1, r2, len, 14), mat);
  m.position.set(x, y, z);
  m.rotation.set(rx, 0, 0);
  parent.add(m);
  return m;
}

/**
 * 程序化 AK47：枪管 +Z 为枪口方向，y=0 为膛线高度
 * 参考真实尺寸：全长约 0.88m，这里按 0.78 建模后统一归一化
 */
function buildAkModel(renderer) {
  const g = new THREE.Group();
  const M = akMaterials();

  // 机匣
  addBox(g, M.metal, 0.034, 0.062, 0.215, 0, -0.016, -0.01);
  // 防尘盖（上机匣）
  addBox(g, M.metalDark, 0.032, 0.022, 0.205, 0, 0.021, -0.012);
  // 弹匣井
  addBox(g, M.metalDark, 0.032, 0.03, 0.055, 0, -0.048, 0.035);

  // 枪管 + 导气管
  addCyl(g, M.steel, 0.0085, 0.0085, 0.30, 0, 0, 0.215);
  addCyl(g, M.metal, 0.0075, 0.0075, 0.19, 0, 0.031, 0.17);

  // 护木
  addBox(g, M.wood, 0.042, 0.038, 0.155, 0, -0.013, 0.175);
  addBox(g, M.wood, 0.034, 0.026, 0.13, 0, 0.028, 0.172);

  // 准星座 / 照门
  addBox(g, M.metalDark, 0.02, 0.05, 0.024, 0, 0.026, 0.335);
  addCyl(g, M.steel, 0.004, 0.004, 0.03, 0, 0.062, 0.335, 0);
  addBox(g, M.metalDark, 0.016, 0.014, 0.022, 0, 0.036, -0.075);

  // 枪口制退器
  addCyl(g, M.metalDark, 0.0125, 0.0115, 0.055, 0, 0, 0.385);

  // 弹匣（向前倾斜的弯弹匣）
  addBox(g, M.metalDark, 0.03, 0.055, 0.052, 0, -0.088, 0.048, -0.22);
  addBox(g, M.metalDark, 0.028, 0.05, 0.046, 0, -0.135, 0.062, -0.42);
  addBox(g, M.metalDark, 0.026, 0.038, 0.04, 0, -0.172, 0.084, -0.6);

  // 握把
  addBox(g, M.polymer, 0.032, 0.1, 0.044, 0, -0.078, -0.078, 0.32);
  // 扳机护圈 + 扳机
  addBox(g, M.metalDark, 0.018, 0.008, 0.062, 0, -0.05, -0.012);
  addBox(g, M.steel, 0.008, 0.026, 0.008, 0, -0.038, -0.006, 0.2);

  // 枪托（分段递减模拟收窄，避免变成一块大板子压在镜头前）
  addBox(g, M.wood, 0.03, 0.048, 0.055, 0, -0.008, -0.168, -0.05);
  addBox(g, M.wood, 0.026, 0.041, 0.05, 0, -0.011, -0.215, -0.05);
  addBox(g, M.wood, 0.028, 0.046, 0.016, 0, -0.013, -0.244, -0.05);

  // 拉机柄
  addCyl(g, M.steel, 0.006, 0.006, 0.036, 0.024, 0.012, 0.03, 0, 0, Math.PI / 2);

  enhanceMaterials(g, getEnvTexture(renderer));
  normalize(g, WEAPONS.ak47.length);

  return { model: g, bolt: null };
}

function attachAkHands(model) {
  // 右手：握住手枪握把（握把前倾 0.32rad，手随握把一起倾）
  const right = buildHand(-1, { radius: 0.032 });
  right.name = 'rightHand';
  right.position.set(0, -0.078, -0.078);
  right.rotation.x = 0.32;
  model.add(right);

  // 左手：托住护木，手指绕横向枪管
  const left = buildHand(1, { skipArm: true, radius: 0.038, fingerTop: 0.03 });
  left.name = 'leftHand';
  left.position.set(0, -0.013, 0.172);
  left.rotation.x = -Math.PI / 2;
  model.add(left);

  // 左小臂单独挂载（不跟随手部旋转）
  model.add(buildArm(
    new THREE.Vector3(0.026, -0.05, 0.14),
    new THREE.Vector3(0.1, -0.9, -0.42).normalize(),
    0.24
  ));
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

  // 近距离补光，让枪身轮廓分明
  const key = new THREE.PointLight(0xffffff, 0.9, 1.6, 2);
  key.position.set(0.14, 0.14, 0.02);
  holder.add(key);
  const fill = new THREE.PointLight(0xdce6f2, 0.18, 1.3, 2);
  fill.position.set(-0.12, -0.14, 0.28);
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
      if (o.isMesh) { o.geometry.dispose(); }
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
