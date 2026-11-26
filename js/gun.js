// 枪械系统：模型加载 + 双手持握 + 射击动画 + 后坐力
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { state } from './state.js';
import { addRecoilKick } from './controls.js';

const GUN_URL = 'assets/models/service-pistol.glb';

// 枪身长度（米）
const GUN_LENGTH = 0.26;

// 普通模式姿态：屏幕右下方，枪口向内汇聚
const POSE_POSITION = new THREE.Vector3(0.185, -0.155, -0.5);
const POSE_ROTATION = new THREE.Euler(-0.1, 0.09, -0.05);

// 真实模式姿态：更贴近视线，抬枪更"沉"
const REAL_POSE_POSITION = new THREE.Vector3(0.17, -0.135, -0.44);
const REAL_POSE_ROTATION = new THREE.Euler(-0.07, 0.075, -0.04);

// 后坐力参数
// kickBackZ 后坐位移 / risePitch 枪口上扬 / swayYaw 水平抖动 / rollSpin 侧翻
const RECOIL = {
  casual: {
    kickBackZ: 0.016, risePitch: 0.085, swayYaw: 0.016, rollSpin: 0.012,
    aimPitch: 0.004, aimYaw: 0.003,
    dampingPos: 20, dampingRot: 28, boltBack: 0.012, boltRecover: 34,
  },
  real: {
    kickBackZ: 0.052, risePitch: 0.3, swayYaw: 0.045, rollSpin: 0.05,
    aimPitch: 0.028, aimYaw: 0.012,
    dampingPos: 13, dampingRot: 17, boltBack: 0.03, boltRecover: 26,
  },
};

let loadPromise = null;
let envTexture = null;

const gun = {
  root: null,       // 外层容器（挂相机）
  model: null,      // 归一化后的模型
  bolt: null,       // 套筒（后滑动画）
  posOffset: new THREE.Vector3(),
  rotOffset: new THREE.Euler(),
  boltOffset: 0,
  swayTime: 0,
  holdBreath: 0,    // 呼吸摆动相位
};

// --- 资源加载 -----------------------------------------------------------

function loadModel() {
  if (loadPromise) return loadPromise;
  loadPromise = new Promise(resolve => {
    new GLTFLoader().load(
      GUN_URL,
      gltf => resolve(gltf),
      undefined,
      err => {
        console.warn('[gun] 模型加载失败：', err);
        resolve(null);
      }
    );
  });
  return loadPromise;
}

// 无贴图金属在没有环境贴图时反射为 0，整把枪会糊成黑块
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
      if (env) {
        mat.envMap = env;
        mat.envMapIntensity = 1.2;
      }
      mat.needsUpdate = true;
    });
  });
}

// 归一化：长度缩放到 GUN_LENGTH，中心归零，枪口朝 -Z
// 注意：内部子节点仍保持原始朝向（+Z 为枪口），手部按此坐标系挂载
function normalize(root) {
  root.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  root.scale.multiplyScalar(GUN_LENGTH / Math.max(size.z, 1e-4));

  root.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(root);
  root.position.sub(box.getCenter(new THREE.Vector3()));

  root.rotation.set(0, Math.PI, 0);
  return root;
}

// --- 手部模型 -----------------------------------------------------------
// 坐标系：模型局部空间（原始米制，未缩放）
//   +Z = 枪口方向，-Z = 枪尾（朝向相机），+Y = 上，+X = 朝向相机的一侧
// 实测握把：x ∈ [-0.020, 0.021]，y ∈ [0.000, 0.090]，z ∈ [-0.068, -0.009]
//          → 握把轴线 (0, 0.045, -0.039)

const GRIP_Y = 0.045;
const GRIP_Z = -0.039;
const SKIN = 0xbf9070;
const SKIN_DARK = 0x9d7355;
const SLEEVE = 0x39414c;

function makeSkinMaterial(color) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.82,
    metalness: 0.0,
  });
}

// 圆滑的手掌/指节：用球体缩放代替方块，避免第一人称下出现硬直角
function roundedMass(mat, sx, sy, sz) {
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 14, 10), mat);
  mesh.scale.set(sx, sy, sz);
  return mesh;
}

/**
 * 一只握枪的手：手掌 + 四根环绕握把的手指 + 拇指 + 小臂
 * @param {number} side  +1 = 掌心在 +X 侧（朝向相机，支撑手），-1 = 掌心在 -X 侧
 * @param {number} fingerY0 最上面一根手指的高度
 */
function buildHand(side, fingerY0, opts = {}) {
  const group = new THREE.Group();
  const skin = makeSkinMaterial(SKIN);
  const skinDark = makeSkinMaterial(SKIN_DARK);
  const sleeve = new THREE.MeshStandardMaterial({
    color: SLEEVE, roughness: 0.93, metalness: 0.0,
  });

  const backstrap = opts.backstrap === true;
  // 主手：掌心压住握把后侧背带（-Z，朝向相机）；支撑手：掌心贴在 +X 侧面
  const palmX = backstrap ? 0.004 : 0.026;
  const palmZ = backstrap ? GRIP_Z - 0.032 : GRIP_Z - 0.004;

  const palm = backstrap
    ? roundedMass(skin, 0.017, 0.036, 0.011)
    : roundedMass(skin, 0.011, 0.036, 0.026);
  palm.position.set(palmX, GRIP_Y + 0.004, palmZ);
  group.add(palm);

  const heel = roundedMass(skin, 0.015, 0.024, 0.021);
  heel.position.set(palmX, GRIP_Y - 0.034, palmZ - 0.004);
  group.add(heel);

  if (backstrap) {
    // 掌背指关节起伏，避免变成一颗光滑的蛋
    const knuckleMat = makeSkinMaterial(SKIN_DARK);
    [-0.011, 0, 0.011].forEach((dx, i) => {
      const k = roundedMass(i === 1 ? skin : knuckleMat, 0.0085, 0.009, 0.007);
      k.position.set(palmX + dx, GRIP_Y + 0.026, palmZ - 0.010);
      group.add(k);
    });
  } else {
    // 虎口：填满两只手在握把拐角处的缝隙，让双手连成一体
    const web = roundedMass(skin, 0.014, 0.032, 0.017);
    web.position.set(0.019, GRIP_Y + 0.002, GRIP_Z - 0.026);
    group.add(web);
  }

  // 四根手指：横向胶囊，从掌心绕过握把前侧，形成清晰的指节起伏
  const fingerYs = [fingerY0, fingerY0 - 0.0165, fingerY0 - 0.032, fingerY0 - 0.046];
  const fingerR = [0.0088, 0.0092, 0.0084, 0.0074];
  const innerX = backstrap ? 0.024 : 0.032;   // 靠掌心一侧
  const outerX = backstrap ? -0.026 : -0.016; // 绕过前侧
  const fingerZ = GRIP_Z + 0.029;             // 握把前侧（前握把带）

  fingerYs.forEach((y, i) => {
    const len = Math.abs(innerX - outerX);
    const finger = new THREE.Mesh(
      new THREE.CapsuleGeometry(fingerR[i], len, 4, 10),
      i === 0 ? skinDark : skin
    );
    finger.rotation.z = Math.PI / 2;          // 胶囊轴转到 X 方向
    finger.position.set((innerX + outerX) / 2, y, fingerZ);
    group.add(finger);
  });

  // 拇指：压在握把上侧，指尖朝前
  const thumb = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.0105, 0.03, 4, 10),
    skin
  );
  thumb.rotation.x = Math.PI / 2;
  thumb.position.set(side * 0.012, GRIP_Y + 0.036, GRIP_Z + 0.024);
  group.add(thumb);

  // 小臂：从手腕陡峭向下伸出，很快离开画面
  const wrist = new THREE.Vector3(palmX + side * 0.006, GRIP_Y - 0.052, palmZ - 0.03);
  const armAngle = -2.32;              // 越接近 -π/2 越向后，越小越向下
  const armDir = new THREE.Vector3(Math.sin(side * 0.18), Math.cos(armAngle), Math.sin(armAngle)).normalize();
  const armLen = 0.30;

  const forearm = new THREE.Mesh(
    new THREE.CylinderGeometry(0.02, 0.028, armLen, 12),
    sleeve
  );
  forearm.position.copy(wrist).addScaledVector(armDir, armLen * 0.5);
  forearm.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), armDir);
  group.add(forearm);

  // 袖口
  const cuff = new THREE.Mesh(
    new THREE.CylinderGeometry(0.023, 0.026, 0.03, 12),
    sleeve
  );
  cuff.position.copy(wrist).addScaledVector(armDir, 0.012);
  cuff.quaternion.copy(forearm.quaternion);
  group.add(cuff);

  return group;
}

function attachHands(model) {
  // 右手（主手）：掌心压住握把后侧背带，手指绕到前侧
  const rightHand = buildHand(-1, 0.072, { backstrap: true });
  rightHand.name = 'rightHand';
  model.add(rightHand);

  // 左手（支撑手）：掌心贴在朝向相机的一侧，位置更低
  const leftHand = buildHand(1, 0.058);
  leftHand.name = 'leftHand';
  model.add(leftHand);

  return { rightHand, leftHand };
}

// --- 构建 / 挂载 --------------------------------------------------------

export async function createGun(renderer) {
  const gltf = await loadModel();
  if (!gltf) return null;

  const model = gltf.scene.clone(true);
  model.traverse(obj => {
    if (obj.isMesh) {
      obj.castShadow = false;
      obj.receiveShadow = false;
    }
  });

  enhanceMaterials(model, getEnvTexture(renderer));
  normalize(model);

  // 套筒节点（后滑动画用）
  let bolt = null;
  model.traverse(obj => {
    if (obj.name && /^slide\//i.test(obj.name) && /gunmetal/i.test(obj.name)) bolt = obj;
  });

  const holder = new THREE.Group();
  holder.name = 'weapon';
  holder.add(model);

  attachHands(model);

  // 近距离补光，让套筒有高光边
  const key = new THREE.PointLight(0xffffff, 0.9, 1.5, 2);
  key.position.set(0.14, 0.14, 0.02);
  holder.add(key);

  const fill = new THREE.PointLight(0xdce6f2, 0.18, 1.2, 2);
  fill.position.set(-0.12, -0.14, 0.28);
  holder.add(fill);

  gun.root = holder;
  gun.model = model;
  gun.bolt = bolt;
  gun.boltRestZ = bolt ? bolt.position.z : 0;

  return holder;
}

export async function attachWeapon(camera, renderer) {
  const weapon = await createGun(renderer);
  if (!weapon) return null;

  camera.add(weapon);
  const pose = state.realMode ? REAL_POSE_POSITION : POSE_POSITION;
  const rot = state.realMode ? REAL_POSE_ROTATION : POSE_ROTATION;
  weapon.position.copy(pose);
  weapon.rotation.copy(rot);
  return weapon;
}

// --- 射击反馈 -----------------------------------------------------------

export function triggerRecoil() {
  const cfg = state.realMode ? RECOIL.real : RECOIL.casual;

  // 位移：向后（+Z）+ 略微下沉
  gun.posOffset.z += cfg.kickBackZ;
  gun.posOffset.y -= cfg.kickBackZ * 0.3;
  gun.posOffset.x += (Math.random() - 0.5) * cfg.kickBackZ * 0.35;

  // 旋转：枪口上扬 + 随机水平偏移 + 侧翻
  gun.rotOffset.x -= cfg.risePitch;
  gun.rotOffset.y += (Math.random() - 0.5) * cfg.swayYaw * 2;
  gun.rotOffset.z += (Math.random() - 0.5) * cfg.rollSpin * 2;

  // 套筒后滑
  gun.boltOffset = cfg.boltBack;

  // 真实模式下，准心会真的被抬起来，需要重新找目标
  if (state.realMode) {
    addRecoilKick(cfg.aimPitch * (0.85 + Math.random() * 0.3),
      (Math.random() - 0.5) * cfg.aimYaw * 2);
  }
}

// --- 每帧更新 -----------------------------------------------------------

export function updateWeapon(dt, elapsed) {
  if (!gun.root) return;

  const cfg = state.realMode ? RECOIL.real : RECOIL.casual;
  const basePos = state.realMode ? REAL_POSE_POSITION : POSE_POSITION;
  const baseRot = state.realMode ? REAL_POSE_ROTATION : POSE_ROTATION;

  // 后坐力衰减
  const dp = Math.exp(-cfg.dampingPos * dt);
  const dr = Math.exp(-cfg.dampingRot * dt);
  gun.posOffset.multiplyScalar(dp);
  gun.rotOffset.x *= dr;
  gun.rotOffset.y *= dr;
  gun.rotOffset.z *= dr;
  gun.boltOffset *= Math.exp(-cfg.boltRecover * dt);

  // 轻微呼吸摆动，避免完全静止像贴图
  gun.holdBreath += dt;
  const breatheY = Math.sin(gun.holdBreath * 1.6) * 0.0016;
  const breatheX = Math.sin(gun.holdBreath * 1.1 + 1.3) * 0.0012;

  gun.root.position.set(
    basePos.x + gun.posOffset.x + breatheX,
    basePos.y + gun.posOffset.y + breatheY,
    basePos.z + gun.posOffset.z
  );
  gun.root.rotation.set(
    baseRot.x + gun.rotOffset.x,
    baseRot.y + gun.rotOffset.y,
    baseRot.z + gun.rotOffset.z
  );

  // 套筒后滑
  if (gun.bolt) gun.bolt.position.z = gun.boltRestZ + gun.boltOffset;
}
