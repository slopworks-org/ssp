// Nuclear Strike mod: a strategic bomber flies in with contrails and drops
// a whistling nuclear bomb (~15 s from approach to mushroom cloud dissipation).
// Features a compact ash crater at ground zero, widespread block demolition,
// a wide ash field with rubble, lingering gray haze, and falling ash around the player.

function syncCratersOnMaterial(mat, craters) {
  if (!mat?.uniforms?.uCraters || !mat.uniforms.uCraterCount) return;
  const list = Array.isArray(craters) ? craters : [];
  const arr = mat.uniforms.uCraters.value;
  const count = Math.min(list.length, arr.length);
  mat.uniforms.uCraterCount.value = count;
  for (let i = 0; i < arr.length; i++) {
    if (i < count) {
      const c = list[i];
      arr[i].set(c.x, c.z, c.radius, 0);
    } else {
      arr[i].set(0, 0, -1, 0);
    }
  }
}

function disposeScorch(entry) {
  for (const g of entry.geometries) g.dispose();
  for (const m of entry.materials) m.dispose();
  for (const inst of entry.instanced) inst.dispose();
  entry.group.parent?.remove(entry.group);
}

// Deterministic 2D hash in [0, 1) for ruins and terrain
function hash2(x, z) {
  const s = Math.sin(x * 127.1 + z * 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

function ringArea(ring) {
  let a = 0;
  for (let i = 0, n = ring.length; i < n; i++) {
    const p = ring[i],
      q = ring[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }

  return a * 0.5;
}

export function activate(api) {
  const THREE = api.THREE;
  const MAX_SCORCHES = 16;

  let state = null;
  const scorches = [];
  let fallout = null; // persistent gray haze and falling ash around the player
  let ruinTextures = null; // cached procedural ruin textures (walls and rubble)

  const tmpV1 = new THREE.Vector3();
  const tmpV2 = new THREE.Vector3();
  const tmpQ = new THREE.Quaternion();
  const tmpM = new THREE.Matrix4();
  const tmpS = new THREE.Vector3();
  const tmpC = new THREE.Color();
  const downVec = new THREE.Vector3(0, -1, 0);
  const fwdZVec = new THREE.Vector3(0, 0, 1);
  const tmpEuler = new THREE.Euler();

  const flashWarm = new THREE.Color(0xffdd94);
  const flashWhite = new THREE.Color(0xffffff);
  const fogBlast = new THREE.Color(0xd87a3e);
  const hazeColor = new THREE.Color(0x8d9198);
  const skyTopHaze = new THREE.Color(0x5c616a);
  const skyBotHaze = new THREE.Color(0x6b6f76);
  const sunBlast = new THREE.Color(0xffc078);
  const sunHaze = new THREE.Color(0xc8ccd4);
  const hemiHaze = new THREE.Color(0x9aa0aa);
  const ashHot = new THREE.Color(0xffa855);
  const ashCool = new THREE.Color(0xb5b1ab);

  function disposeRuinTextures() {
    if (!ruinTextures) return;
    ruinTextures.wall?.dispose();
    ruinTextures.rubble?.dispose();
    ruinTextures = null;
  }

  function syncAllScorchCraters(world, extraMat) {
    const craters = world?.raw?.collision?.ground?.craters;
    if (!craters) return;
    if (extraMat) syncCratersOnMaterial(extraMat, craters);
    for (const sc of scorches) syncCratersOnMaterial(sc.blanketMat, craters);
  }

  function clearScorches() {
    while (scorches.length) disposeScorch(scorches.pop());
  }

  // Save the original world atmosphere once and create the gray haze and falling ash system
  function ensureFallout(world) {
    if (fallout) return fallout;

    const scene = api.raw?.scene || null;
    const fog = scene?.fog && scene.fog.color ? scene.fog : null;
    const origFog = fog
      ? { color: fog.color.clone(), near: fog.near, far: fog.far }
      : null;

    const skyObj = scene?.getObjectByName?.("sky") || null;
    const skyU = skyObj?.material?.uniforms || null;
    const origSky =
      skyU && skyU.top?.value && skyU.horizon?.value && skyU.bottom?.value
        ? {
            top: skyU.top.value.clone(),
            horizon: skyU.horizon.value.clone(),
            bottom: skyU.bottom.value.clone(),
          }
        : null;

    const lights = [];
    if (scene) {
      for (const ch of scene.children) {
        if (ch.isDirectionalLight || ch.isHemisphereLight) {
          lights.push({
            light: ch,
            isDir: !!ch.isDirectionalLight,
            origColor: ch.color.clone(),
            origIntensity: ch.intensity,
          });
        }
      }
    }

    // Falling ash around the player: a single lightweight InstancedMesh (280 flakes) wrapped seamlessly in 3D volume
    const ASH_COUNT = 280;
    const BOX_XZ = 96;
    const BOX_Y = 54;
    const geo = new THREE.PlaneGeometry(0.22, 0.16);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xd0ccc5,
      transparent: true,
      opacity: 0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, ASH_COUNT);
    mesh.name = "nuke-fallout-ash";
    mesh.frustumCulled = false;

    const pp = api.player.position;
    const flakes = [];
    for (let i = 0; i < ASH_COUNT; i++) {
      const ox = (Math.random() - 0.5) * BOX_XZ;
      const oy = (Math.random() - 0.5) * BOX_Y;
      const oz = (Math.random() - 0.5) * BOX_XZ;
      const sc = 0.55 + Math.random() * 1.35;
      flakes.push({
        x: pp.x + ox,
        y: pp.y + oy,
        z: pp.z + oz,
        vy: -(1.8 + Math.random() * 2.8),
        vx: 1.4 + Math.random() * 2.6,
        vz: (Math.random() - 0.5) * 2.2,
        phase: Math.random() * 6.28,
        spin: (Math.random() - 0.5) * 2.6,
        sc,
      });
      tmpV2.set(pp.x + ox, pp.y + oy, pp.z + oz);
      tmpQ.identity();
      tmpS.setScalar(sc);
      tmpM.compose(tmpV2, tmpQ, tmpS);
      mesh.setMatrixAt(i, tmpM);
    }

    mesh.instanceMatrix.needsUpdate = true;
    world.group.add(mesh);

    fallout = {
      fog,
      origFog,
      skyU,
      origSky,
      lights,
      mesh,
      geo,
      mat,
      flakes,
      boxXZ: BOX_XZ,
      boxY: BOX_Y,
      haze: 0, // 0..1 — persistent gray haze and falling ash intensity
      blastGlow: 0, // 0..1 — temporary orange illumination and fog flash on detonation
      time: 0,
    };
    return fallout;
  }

  function applyAtmosphere() {
    if (!fallout) return;
    const f = fallout;
    const hz = THREE.MathUtils.clamp(f.haze, 0, 1);
    const bg = THREE.MathUtils.clamp(f.blastGlow, 0, 1);

    if (f.fog && f.origFog) {
      f.fog.color
        .copy(f.origFog.color)
        .lerp(hazeColor, hz * 0.88)
        .lerp(fogBlast, bg * 0.65);
      if (
        typeof f.origFog.near === "number" &&
        typeof f.origFog.far === "number"
      ) {
        const targetNear = Math.min(f.origFog.near, 45);
        const targetFar = Math.min(f.origFog.far, 920);
        f.fog.near = THREE.MathUtils.lerp(f.origFog.near, targetNear, hz);
        f.fog.far = THREE.MathUtils.lerp(f.origFog.far, targetFar, hz);
      }
    }

    if (f.skyU && f.origSky) {
      f.skyU.top.value
        .copy(f.origSky.top)
        .lerp(skyTopHaze, hz * 0.85)
        .lerp(fogBlast, bg * 0.35);
      f.skyU.horizon.value
        .copy(f.origSky.horizon)
        .lerp(hazeColor, hz * 0.9)
        .lerp(fogBlast, bg * 0.6);
      f.skyU.bottom.value
        .copy(f.origSky.bottom)
        .lerp(skyBotHaze, hz * 0.85)
        .lerp(fogBlast, bg * 0.45);
    }

    // Smooth blast tint and overcast shift through existing lights (0 shader recompilations!)
    for (const l of f.lights) {
      if (l.isDir) {
        l.light.color
          .copy(l.origColor)
          .lerp(sunHaze, hz * 0.65)
          .lerp(sunBlast, bg * 0.85);
        l.light.intensity = l.origIntensity * (1 - hz * 0.35 + bg * 1.15);
      } else {
        l.light.color
          .copy(l.origColor)
          .lerp(hemiHaze, hz * 0.65)
          .lerp(sunBlast, bg * 0.45);
        l.light.intensity = l.origIntensity * (1 - hz * 0.2 + bg * 0.45);
      }
    }
  }

  function clearFallout() {
    if (!fallout) return;
    const f = fallout;
    fallout = null;

    if (f.fog && f.origFog) {
      f.fog.color.copy(f.origFog.color);
      if (typeof f.origFog.near === "number") f.fog.near = f.origFog.near;
      if (typeof f.origFog.far === "number") f.fog.far = f.origFog.far;
    }

    if (f.skyU && f.origSky) {
      f.skyU.top.value.copy(f.origSky.top);
      f.skyU.horizon.value.copy(f.origSky.horizon);
      f.skyU.bottom.value.copy(f.origSky.bottom);
    }

    for (const l of f.lights) {
      l.light.color.copy(l.origColor);
      l.light.intensity = l.origIntensity;
    }

    f.mesh.parent?.remove(f.mesh);
    f.mesh.dispose();
    f.geo.dispose();
    f.mat.dispose();
  }

  function disposeState() {
    if (!state) return;
    const s = state;
    state = null;

    if (s.audioStop) {
      try {
        s.audioStop();
      } catch {
        /* ignore */
      }
    }

    if (fallout) {
      fallout.blastGlow = 0;
      applyAtmosphere();
    }

    if (s.flashMesh) {
      s.flashMesh.parent?.remove(s.flashMesh);
    }

    if (!s.aftermathDone) {
      s.craterAshMat?.dispose();
      s.blanketMat?.dispose();
      s.lipMat?.dispose();
    }

    for (const g of s.geometries) g.dispose();
    for (const m of s.materials) m.dispose();
    for (const inst of s.instanced) inst.dispose();

    s.root.parent?.remove(s.root);
  }

  // Polar grid (for the narrow ejecta rim around the crater edge)
  function buildPolarSurface(cx, cz, rings, seg, yFn, flipWinding) {
    const cols = seg + 1;
    const pos = new Float32Array(rings.length * cols * 3);
    const alpha = new Float32Array(rings.length * cols);
    const radial = new Float32Array(rings.length * cols);
    const indices = [];

    for (let rIdx = 0; rIdx < rings.length; rIdx++) {
      const ring = rings[rIdx];
      for (let aIdx = 0; aIdx <= seg; aIdx++) {
        const ang = (aIdx / seg) * Math.PI * 2;
        const x = Math.cos(ang) * ring.r;
        const z = Math.sin(ang) * ring.r;
        const idx = rIdx * cols + aIdx;
        pos[idx * 3] = x;
        pos[idx * 3 + 1] = yFn(cx + x, cz + z, ring, ang);
        pos[idx * 3 + 2] = z;
        alpha[idx] = ring.a;
        radial[idx] = ring.t;
      }
    }

    for (let rIdx = 0; rIdx < rings.length - 1; rIdx++) {
      for (let aIdx = 0; aIdx < seg; aIdx++) {
        const a = rIdx * cols + aIdx;
        const b = a + 1;
        const c = (rIdx + 1) * cols + aIdx;
        const d = c + 1;
        if (flipWinding) indices.push(a, c, b, b, c, d);
        else indices.push(a, b, c, b, d, c);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("aAlpha", new THREE.BufferAttribute(alpha, 1));
    geo.setAttribute("aRadial", new THREE.BufferAttribute(radial, 1));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  }

  // Ash blanket aligned strictly to the HeightField grid with the same triangle diagonal —
  // zero gaps on hills and zero floating patches in valleys
  function buildTerrainAshSurface(world, cx, cz, craterR, ashR) {
    const dy = 0.17; // above terrain, lawns (0.04..0.075), and roads (up to 0.135)
    const hf = world.raw?.collision?.ground;
    const useHfGrid = Boolean(
      hf && !hf.isFlat && hf.data && hf.res > 2 && hf.step > 0 && hf.step <= 45,
    );

    let cols, rows, pos, indices;

    if (useHfGrid) {
      const { minX, minZ, step, res, data } = hf;
      const pad = step * 1.5;
      const i0 = Math.max(0, Math.floor((cx - ashR - pad - minX) / step));
      const i1 = Math.min(res - 1, Math.ceil((cx + ashR + pad - minX) / step));
      const j0 = Math.max(0, Math.floor((cz - ashR - pad - minZ) / step));
      const j1 = Math.min(res - 1, Math.ceil((cz + ashR + pad - minZ) / step));

      cols = i1 - i0 + 1;
      rows = j1 - j0 + 1;
      pos = new Float32Array(cols * rows * 3);

      for (let r = 0; r < rows; r++) {
        const iz = j0 + r;
        const wz = minZ + iz * step;
        const lz = wz - cz;
        const rowOff = iz * res;
        for (let c = 0; c < cols; c++) {
          const ix = i0 + c;
          const wx = minX + ix * step;
          const idx = (r * cols + c) * 3;
          pos[idx] = wx - cx;
          pos[idx + 1] = data[rowOff + ix] + dy;
          pos[idx + 2] = lz;
        }
      }

      indices = [];
      const outerSq = (ashR + step * 1.6) * (ashR + step * 1.6);
      const innerSq =
        Math.max(0, craterR - step * 1.6) * Math.max(0, craterR - step * 1.6);

      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const a = r * cols + c;
          const b = a + cols;
          const d1 = a + 1;
          const d2 = b + 1;

          const ax = pos[a * 3],
            az = pos[a * 3 + 2];
          const bx = pos[b * 3],
            bz = pos[b * 3 + 2];
          const cx1 = pos[d1 * 3],
            cz1 = pos[d1 * 3 + 2];
          const dx2 = pos[d2 * 3],
            dz2 = pos[d2 * 3 + 2];

          const r0 = ax * ax + az * az;
          const r1 = bx * bx + bz * bz;
          const r2 = cx1 * cx1 + cz1 * cz1;
          const r3 = dx2 * dx2 + dz2 * dz2;

          if (Math.min(r0, r1, r2, r3) > outerSq) continue;
          if (Math.max(r0, r1, r2, r3) < innerSq) continue;

          // Same diagonal as Skystreet terrainGeometry: (i, j+1) -> (i+1, j)
          indices.push(a, b, d1, d1, b, d2);
        }
      }
    } else {
      // Fallback path for flat maps (HeightField.flat)
      const step = Math.max(14, Math.min(24, ashR / 28));
      const half = Math.ceil((ashR + step) / step);
      cols = half * 2 + 1;
      rows = half * 2 + 1;
      pos = new Float32Array(cols * rows * 3);

      for (let r = 0; r < rows; r++) {
        const lz = (r - half) * step;
        for (let c = 0; c < cols; c++) {
          const lx = (c - half) * step;
          const idx = (r * cols + c) * 3;
          pos[idx] = lx;
          pos[idx + 1] = world.baseHeightAt(cx + lx, cz + lz) + dy;
          pos[idx + 2] = lz;
        }
      }

      indices = [];
      const outerSq = (ashR + step * 1.6) * (ashR + step * 1.6);
      const innerSq =
        Math.max(0, craterR - step * 1.6) * Math.max(0, craterR - step * 1.6);
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const a = r * cols + c;
          const b = a + cols;
          const d1 = a + 1;
          const d2 = b + 1;
          const mx = pos[a * 3] + step * 0.5;
          const mz = pos[a * 3 + 2] + step * 0.5;
          const md = mx * mx + mz * mz;
          if (md > outerSq || md < innerSq) continue;
          indices.push(a, b, d1, d1, b, d2);
        }
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  }

  // Procedural ruin textures: soot-stained concrete with shattered windows + broken rubble/char
  function getRuinTextures() {
    if (ruinTextures) return ruinTextures;
    if (typeof document === "undefined") {
      ruinTextures = { wall: null, rubble: null };
      return ruinTextures;
    }

    let seed = 4219;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;

    // 1. Ruined concrete wall texture (12x12 m per tile: ~4 floors x 4 window openings)
    const S = 512;
    const wc = document.createElement("canvas");
    wc.width = wc.height = S;
    const wctx = wc.getContext("2d");

    wctx.fillStyle = "#55524e";
    wctx.fillRect(0, 0, S, S);

    // Concrete panels and streaks
    for (let i = 0; i < 90; i++) {
      const x = rnd() * S,
        y = rnd() * S;
      const w = 18 + rnd() * 75,
        h = 14 + rnd() * 55;
      const v = Math.floor(62 + rnd() * 44);
      wctx.fillStyle = `rgba(${v},${v - 2},${v - 5},${0.16 + rnd() * 0.2})`;
      wctx.fillRect(x, y, w, h);
    }

    // Inter-floor seams
    for (let fl = 0; fl < 4; fl++) {
      const y = fl * (S / 4);
      wctx.fillStyle = "rgba(22,20,18,0.48)";
      wctx.fillRect(0, y, S, 4);
      wctx.fillStyle = "rgba(130,126,120,0.18)";
      wctx.fillRect(0, y + 4, S, 2);
    }

    // Shattered dark windows with upward soot streaks
    for (let fl = 0; fl < 4; fl++) {
      for (let col = 0; col < 4; col++) {
        const wx = col * (S / 4) + 22;
        const wy = fl * (S / 4) + 26;
        const ww = 78;
        const wh = 68;

        // Soot streak above window
        const soot = wctx.createLinearGradient(wx, wy + 12, wx, wy - 44);
        soot.addColorStop(0, "rgba(14,12,11,0.72)");
        soot.addColorStop(1, "rgba(14,12,11,0.0)");
        wctx.fillStyle = soot;
        wctx.fillRect(wx - 8, wy - 44, ww + 16, 56);

        // Dark void of broken window
        wctx.fillStyle = "#151414";
        wctx.fillRect(wx, wy, ww, wh);

        // Inner shadow / frame remnants
        wctx.strokeStyle = "rgba(34,32,30,0.9)";
        wctx.lineWidth = 4;
        wctx.strokeRect(wx, wy, ww, wh);
        if (rnd() > 0.45) {
          wctx.fillStyle = "rgba(62,58,54,0.65)";
          wctx.fillRect(wx + ww * 0.48, wy, 3, wh * (0.4 + rnd() * 0.6));
        }
      }
    }

    // Concrete cracks
    wctx.strokeStyle = "rgba(16,15,14,0.58)";
    for (let k = 0; k < 46; k++) {
      let x = rnd() * S,
        y = rnd() * S;
      wctx.lineWidth = 1 + rnd() * 2;
      wctx.beginPath();
      wctx.moveTo(x, y);
      const segs = 3 + Math.floor(rnd() * 5);
      for (let j = 0; j < segs; j++) {
        x += (rnd() - 0.5) * 40;
        y += (rnd() - 0.5) * 44;
        wctx.lineTo(x, y);
      }

      wctx.stroke();
    }

    // Ash and soot grain
    const wImg = wctx.getImageData(0, 0, S, S);
    const wd = wImg.data;
    for (let i = 0; i < S * S; i++) {
      const n = (rnd() - 0.5) * 26;
      wd[i * 4] = Math.max(0, Math.min(255, wd[i * 4] + n));
      wd[i * 4 + 1] = Math.max(0, Math.min(255, wd[i * 4 + 1] + n));
      wd[i * 4 + 2] = Math.max(0, Math.min(255, wd[i * 4 + 2] + n));
    }

    wctx.putImageData(wImg, 0, 0);

    const wallTex = new THREE.CanvasTexture(wc);
    wallTex.wrapS = THREE.RepeatWrapping;
    wallTex.wrapT = THREE.RepeatWrapping;
    wallTex.colorSpace = THREE.SRGBColorSpace;
    wallTex.anisotropy = 8;

    // 2. Rubble texture (broken concrete, gravel, soot, debris)
    const rc = document.createElement("canvas");
    rc.width = rc.height = S;
    const rctx = rc.getContext("2d");

    rctx.fillStyle = "#33312f";
    rctx.fillRect(0, 0, S, S);

    // Soot patches and gray concrete chunks
    for (let k = 0; k < 240; k++) {
      const x = rnd() * S,
        y = rnd() * S;
      const rw = 8 + rnd() * 34,
        rh = 6 + rnd() * 24;
      const v = Math.floor(34 + rnd() * 78);
      const warm = rnd() < 0.22 ? 8 : 0;
      rctx.save();
      rctx.translate(x, y);
      rctx.rotate(rnd() * Math.PI);
      rctx.fillStyle = `rgba(${v + warm},${v},${v - 3},${0.35 + rnd() * 0.45})`;
      rctx.fillRect(-rw * 0.5, -rh * 0.5, rw, rh);
      rctx.strokeStyle = "rgba(15,14,13,0.45)";
      rctx.lineWidth = 1.2;
      rctx.strokeRect(-rw * 0.5, -rh * 0.5, rw, rh);
      rctx.restore();
    }

    // Fine gravel chips and dark voids between debris
    for (let k = 0; k < 900; k++) {
      const x = rnd() * S,
        y = rnd() * S;
      const rw = 2 + rnd() * 8,
        rh = 2 + rnd() * 7;
      const dark = rnd() < 0.45;
      const v = dark
        ? Math.floor(16 + rnd() * 24)
        : Math.floor(78 + rnd() * 58);
      rctx.fillStyle = `rgba(${v},${v - 1},${v - 3},${0.45 + rnd() * 0.4})`;
      rctx.fillRect(x, y, rw, rh);
    }

    const rImg = rctx.getImageData(0, 0, S, S);
    const rd = rImg.data;
    for (let i = 0; i < S * S; i++) {
      const n = (rnd() - 0.5) * 28;
      rd[i * 4] = Math.max(0, Math.min(255, rd[i * 4] + n));
      rd[i * 4 + 1] = Math.max(0, Math.min(255, rd[i * 4 + 1] + n));
      rd[i * 4 + 2] = Math.max(0, Math.min(255, rd[i * 4 + 2] + n));
    }

    rctx.putImageData(rImg, 0, 0);

    const rubbleTex = new THREE.CanvasTexture(rc);
    rubbleTex.wrapS = THREE.RepeatWrapping;
    rubbleTex.wrapT = THREE.RepeatWrapping;
    rubbleTex.colorSpace = THREE.SRGBColorSpace;
    rubbleTex.anisotropy = 8;

    ruinTextures = { wall: wallTex, rubble: rubbleTex };
    return ruinTextures;
  }

  // 3D model of a strategic bomber (nose along +Z, wingspan ~66 m)
  function buildBomber(geometries, materials) {
    const g = new THREE.Group();

    const hullMat = new THREE.MeshLambertMaterial({
      color: 0x4d5660,
      emissive: 0x0b0e12,
    });
    const darkMat = new THREE.MeshLambertMaterial({ color: 0x2a3038 });
    const glassMat = new THREE.MeshLambertMaterial({
      color: 0x1a2c3d,
      emissive: 0x0c1e2e,
    });
    const exhaustMat = new THREE.MeshBasicMaterial({
      color: 0xffaa44,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const trailMat = new THREE.MeshBasicMaterial({
      color: 0xe6edf5,
      transparent: true,
      opacity: 0.34,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const redNavMat = new THREE.MeshBasicMaterial({ color: 0xff3b30 });
    const greenNavMat = new THREE.MeshBasicMaterial({ color: 0x34c759 });
    materials.push(
      hullMat,
      darkMat,
      glassMat,
      exhaustMat,
      trailMat,
      redNavMat,
      greenNavMat,
    );

    const fPts = [
      new THREE.Vector2(0.0, -30),
      new THREE.Vector2(0.9, -27),
      new THREE.Vector2(2.1, -18),
      new THREE.Vector2(2.8, -6),
      new THREE.Vector2(2.9, 10),
      new THREE.Vector2(2.5, 20),
      new THREE.Vector2(1.5, 26),
      new THREE.Vector2(0.0, 29),
    ];
    const fuseGeo = new THREE.LatheGeometry(fPts, 20);
    fuseGeo.rotateX(Math.PI / 2);
    geometries.push(fuseGeo);
    g.add(new THREE.Mesh(fuseGeo, hullMat));

    const canopyGeo = new THREE.SphereGeometry(
      2.0,
      14,
      10,
      0,
      Math.PI * 2,
      0,
      Math.PI * 0.5,
    );
    canopyGeo.scale(0.95, 0.55, 2.3);
    const canopy = new THREE.Mesh(canopyGeo, glassMat);
    canopy.position.set(0, 1.85, 19.5);
    geometries.push(canopyGeo);
    g.add(canopy);

    const wingGeo = new THREE.BoxGeometry(34, 0.9, 7.6);
    const navGeo = new THREE.SphereGeometry(0.55, 8, 6);
    geometries.push(wingGeo, navGeo);
    for (const side of [-1, 1]) {
      const wing = new THREE.Mesh(wingGeo, hullMat);
      wing.position.set(side * 16.2, 0.7, -1.8);
      wing.rotation.y = side * 0.34;
      wing.rotation.z = side * -0.04;
      g.add(wing);

      const nav = new THREE.Mesh(navGeo, side < 0 ? redNavMat : greenNavMat);
      nav.position.set(side * 32.5, 0.1, -7.4);
      g.add(nav);
    }

    const podGeo = new THREE.CylinderGeometry(1.05, 0.9, 7.5, 14);
    podGeo.rotateX(Math.PI / 2);
    const pylonGeo = new THREE.BoxGeometry(0.45, 2.2, 3.2);
    const flameGeo = new THREE.ConeGeometry(0.75, 4.8, 10, 1, true);
    flameGeo.rotateX(-Math.PI / 2);
    const contrailGeo = new THREE.ConeGeometry(3.2, 165, 10, 1, true);
    contrailGeo.rotateX(Math.PI / 2);
    contrailGeo.translate(0, 0, -84);
    geometries.push(podGeo, pylonGeo, flameGeo, contrailGeo);

    const engOffsets = [
      { x: -11.5, y: -1.4, z: 1.0 },
      { x: -21.5, y: -1.8, z: -2.6 },
      { x: 11.5, y: -1.4, z: 1.0 },
      { x: 21.5, y: -1.8, z: -2.6 },
    ];
    for (const eo of engOffsets) {
      const pylon = new THREE.Mesh(pylonGeo, darkMat);
      pylon.position.set(eo.x, eo.y + 1.3, eo.z + 0.5);
      g.add(pylon);

      const pod = new THREE.Mesh(podGeo, darkMat);
      pod.position.set(eo.x, eo.y, eo.z);
      g.add(pod);

      const flame = new THREE.Mesh(flameGeo, exhaustMat);
      flame.position.set(eo.x, eo.y, eo.z - 5.9);
      g.add(flame);

      const contrail = new THREE.Mesh(contrailGeo, trailMat);
      contrail.position.set(eo.x, eo.y, eo.z - 5.0);
      g.add(contrail);
    }

    const finGeo = new THREE.BoxGeometry(0.7, 11.5, 6.2);
    const fin = new THREE.Mesh(finGeo, hullMat);
    fin.position.set(0, 6.2, -23.5);
    fin.rotation.x = -0.32;
    geometries.push(finGeo);
    g.add(fin);

    const hStabGeo = new THREE.BoxGeometry(19.5, 0.55, 4.2);
    const hStab = new THREE.Mesh(hStabGeo, hullMat);
    hStab.position.set(0, 1.4, -24.5);
    geometries.push(hStabGeo);
    g.add(hStab);

    const doorGeo = new THREE.BoxGeometry(1.5, 0.25, 11.0);
    geometries.push(doorGeo);
    const bayLeft = new THREE.Group();
    bayLeft.position.set(-1.5, -2.65, 1.5);
    const doorL = new THREE.Mesh(doorGeo, darkMat);
    doorL.position.x = 0.75;
    bayLeft.add(doorL);
    g.add(bayLeft);

    const bayRight = new THREE.Group();
    bayRight.position.set(1.5, -2.65, 1.5);
    const doorR = new THREE.Mesh(doorGeo, darkMat);
    doorR.position.x = -0.75;
    bayRight.add(doorR);
    g.add(bayRight);

    return { group: g, bayLeft, bayRight, trailMat, exhaustMat };
  }

  // 3D model of a nuclear aerial bomb with stabilizers (nose along -Y)
  function buildBomb(geometries, materials) {
    const g = new THREE.Group();

    const pts = [
      new THREE.Vector2(0.0, -7.8),
      new THREE.Vector2(1.0, -6.4),
      new THREE.Vector2(1.9, -4.0),
      new THREE.Vector2(2.2, -0.8),
      new THREE.Vector2(2.1, 2.6),
      new THREE.Vector2(1.45, 5.4),
      new THREE.Vector2(0.85, 7.2),
      new THREE.Vector2(0.0, 7.5),
    ];
    const bodyGeo = new THREE.LatheGeometry(pts, 22);
    const bodyMat = new THREE.MeshLambertMaterial({
      color: 0x3a4338,
      emissive: 0x0f120d,
    });
    geometries.push(bodyGeo);
    materials.push(bodyMat);
    g.add(new THREE.Mesh(bodyGeo, bodyMat));

    const bandGeo = new THREE.CylinderGeometry(2.24, 2.24, 1.35, 22, 1, true);
    const bandMat = new THREE.MeshBasicMaterial({
      color: 0xf4c430,
      side: THREE.DoubleSide,
    });
    const band = new THREE.Mesh(bandGeo, bandMat);
    band.position.y = -0.8;
    geometries.push(bandGeo);
    materials.push(bandMat);
    g.add(band);

    const noseGeo = new THREE.SphereGeometry(0.85, 12, 10);
    const noseMat = new THREE.MeshBasicMaterial({ color: 0xff9b35 });
    const nose = new THREE.Mesh(noseGeo, noseMat);
    nose.position.y = -7.1;
    geometries.push(noseGeo);
    materials.push(noseMat);
    g.add(nose);

    const finGeo = new THREE.BoxGeometry(0.28, 3.8, 3.4);
    const finMat = new THREE.MeshLambertMaterial({ color: 0x262a28 });
    geometries.push(finGeo);
    materials.push(finMat);
    for (let i = 0; i < 4; i++) {
      const fin = new THREE.Mesh(finGeo, finMat);
      const a = (i / 4) * Math.PI * 2;
      fin.position.set(Math.cos(a) * 2.15, 5.4, Math.sin(a) * 2.15);
      fin.rotation.y = -a + Math.PI / 2;
      g.add(fin);
    }

    const tailRingGeo = new THREE.TorusGeometry(3.1, 0.22, 8, 22);
    tailRingGeo.rotateX(Math.PI / 2);
    const tailRing = new THREE.Mesh(tailRingGeo, finMat);
    tailRing.position.y = 6.8;
    geometries.push(tailRingGeo);
    g.add(tailRing);

    const wakeGeo = new THREE.ConeGeometry(2.8, 42, 12, 1, true);
    wakeGeo.translate(0, 26, 0);
    const wakeMat = new THREE.MeshBasicMaterial({
      color: 0xffe4b8,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    geometries.push(wakeGeo);
    materials.push(wakeMat);
    g.add(new THREE.Mesh(wakeGeo, wakeMat));

    return { group: g, wakeMat };
  }

  // Tactical target marker (inner ring: crater, outer ring: blast radius)
  function buildTargetMarker(craterR, blastR, geometries, materials) {
    const g = new THREE.Group();

    const outerGeo = new THREE.RingGeometry(blastR * 0.96, blastR, 72);
    outerGeo.rotateX(-Math.PI / 2);
    const outerMat = new THREE.MeshBasicMaterial({
      color: 0xff3b2f,
      transparent: true,
      opacity: 0.42,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    geometries.push(outerGeo);
    materials.push(outerMat);
    g.add(new THREE.Mesh(outerGeo, outerMat));

    const innerGeo = new THREE.RingGeometry(craterR * 0.85, craterR * 0.96, 48);
    innerGeo.rotateX(-Math.PI / 2);
    const innerMat = new THREE.MeshBasicMaterial({
      color: 0xffaa22,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    geometries.push(innerGeo);
    materials.push(innerMat);
    const inner = new THREE.Mesh(innerGeo, innerMat);
    g.add(inner);

    const beaconGeo = new THREE.CylinderGeometry(1.2, 4.2, 420, 14, 1, true);
    beaconGeo.translate(0, 210, 0);
    const beaconMat = new THREE.MeshBasicMaterial({
      color: 0xff4422,
      transparent: true,
      opacity: 0.2,
      side: THREE.DoubleSide,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    geometries.push(beaconGeo);
    materials.push(beaconMat);
    g.add(new THREE.Mesh(beaconGeo, beaconMat));

    return { group: g, outerMat, innerMat, beaconMat, inner };
  }

  // Shared cacheable plasma and smoke shader (compiled in WebGL once for all mushroom cloud parts!)
  const CLOUD_VERT = /* glsl */ `
		uniform float uTime;
		uniform float uFlow;
		uniform float uDisp;
		varying vec3 vNormalW;
		varying float vNoise;

		float turb( vec3 p ) {
			float a = sin( p.x * 2.1 + p.y * 1.7 - uTime * uFlow * 1.4 ) * cos( p.z * 2.3 + p.y * 1.3 );
			float b = sin( p.x * 4.5 - p.z * 3.9 + uTime * uFlow * 2.2 ) * cos( p.y * 4.1 - uTime * uFlow * 1.8 );
			float c = sin( ( p.x + p.y + p.z ) * 7.2 - uTime * uFlow * 3.1 );
			return a * 0.52 + b * 0.32 + c * 0.16;
		}

		void main() {
			vec3 p = position;
			float n = turb( normalize( p + vec3( 0.0001 ) ) * 2.6 + vec3( 0.0, -uTime * uFlow * 0.35, 0.0 ) );
			vNoise = n;
			vec3 displaced = p + normal * ( n * uDisp * max( length( p ), 0.5 ) );
			vNormalW = normalize( mat3( modelMatrix ) * normal );
			gl_Position = projectionMatrix * modelViewMatrix * vec4( displaced, 1.0 );
		}
	`;

  const CLOUD_FRAG = /* glsl */ `
		uniform float uHeat;
		uniform float uEmber;
		uniform float uOpacity;
		uniform vec3 uSunDir;
		varying vec3 vNormalW;
		varying float vNoise;

		void main() {
			vec3 nrm = normalize( vNormalW );
			float sunLit = dot( nrm, uSunDir ) * 0.5 + 0.5;
			float underGlow = clamp( -nrm.y * 0.6 + 0.4, 0.0, 1.0 );
			float hot = clamp( uHeat * 1.15 - vNoise * 0.42, 0.0, 1.35 );

			vec3 sootDark = vec3( 0.12, 0.105, 0.10 );
			vec3 sootLit = vec3( 0.50, 0.47, 0.44 );
			vec3 smokeCol = mix( sootDark, sootLit, sunLit * 0.85 );

			vec3 redCol = vec3( 0.92, 0.16, 0.03 );
			vec3 orangeCol = vec3( 1.0, 0.52, 0.09 );
			vec3 whiteCol = vec3( 1.0, 0.97, 0.84 );

			vec3 fireCol = mix( redCol, orangeCol, smoothstep( 0.15, 0.58, hot ) );
			fireCol = mix( fireCol, whiteCol, smoothstep( 0.62, 1.05, hot ) );

			float fireMask = smoothstep( 0.08, 0.72, hot );
			vec3 col = mix( smokeCol, fireCol, fireMask );

			float emberMask = uEmber * underGlow * smoothstep( -0.4, 0.5, -vNoise + 0.15 );
			col += vec3( 1.0, 0.36, 0.06 ) * emberMask * 0.95;

			gl_FragColor = vec4( col, uOpacity );
			#include <colorspace_fragment>
		}
	`;

  function createCloudShaderMaterial({
    heat = 1.0,
    ember = 0.8,
    opacity = 1.0,
    flowSpeed = 1.0,
    dispAmp = 0.14,
  } = {}) {
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: true,
      uniforms: {
        uTime: { value: 0 },
        uHeat: { value: heat },
        uEmber: { value: ember },
        uOpacity: { value: opacity },
        uFlow: { value: flowSpeed },
        uDisp: { value: dispAmp },
        uSunDir: { value: new THREE.Vector3(0.45, 0.6, -0.55).normalize() },
      },
      vertexShader: CLOUD_VERT,
      fragmentShader: CLOUD_FRAG,
    });
    mat.customProgramCacheKey = () => "nuke-cloud-v1";
    return mat;
  }

  function createShockDomeMaterial() {
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      uniforms: {
        uOpacity: { value: 0 },
        uColor: { value: new THREE.Color(0xffe8c4) },
      },
      vertexShader: /* glsl */ `
				varying vec3 vNormalV;
				varying vec3 vViewDir;
				varying float vY;
				void main() {
					vec4 mv = modelViewMatrix * vec4( position, 1.0 );
					vNormalV = normalize( normalMatrix * normal );
					vViewDir = normalize( -mv.xyz );
					vY = clamp( position.y, 0.0, 1.0 );
					gl_Position = projectionMatrix * mv;
				}
			`,
      fragmentShader: /* glsl */ `
				uniform float uOpacity;
				uniform vec3 uColor;
				varying vec3 vNormalV;
				varying vec3 vViewDir;
				varying float vY;
				void main() {
					float ndv = abs( dot( normalize( vNormalV ), normalize( vViewDir ) ) );
					float rim = pow( 1.0 - ndv, 2.2 );
					float groundBand = smoothstep( 0.35, 0.0, vY ) * 0.55;
					float a = ( rim * 0.85 + 0.12 + groundBand ) * uOpacity;
					gl_FragColor = vec4( uColor, clamp( a, 0.0, 0.9 ) );
					#include <colorspace_fragment>
				}
			`,
    });
    mat.customProgramCacheKey = () => "nuke-shock-v1";
    return mat;
  }

  // Ash and fused-slag shader for the crater itself (dark fused slag + layered ash)
  function createAshCraterMaterial(cx, cz, craterR) {
    const mat = new THREE.ShaderMaterial({
      side: THREE.DoubleSide,
      fog: true,
      uniforms: {
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
        uCenter: { value: new THREE.Vector2(cx, cz) },
        uRadius: { value: craterR },
        uHeat: { value: 1.0 },
        uTime: { value: 0.0 },
        uSunDir: { value: new THREE.Vector3(0.45, 0.6, -0.55).normalize() },
      },
      vertexShader: /* glsl */ `
				varying vec3 vWorldPos;
				varying vec3 vNormalW;
				varying float vRadial;
				#include <fog_pars_vertex>
				void main() {
					vRadial = uv.y;
					vec4 wp = modelMatrix * vec4( position, 1.0 );
					vWorldPos = wp.xyz;
					vNormalW = normalize( mat3( modelMatrix ) * normal );
					vec4 mvPosition = viewMatrix * wp;
					gl_Position = projectionMatrix * mvPosition;
					#include <fog_vertex>
				}
			`,
      fragmentShader: /* glsl */ `
				uniform vec2 uCenter;
				uniform float uRadius;
				uniform float uHeat;
				uniform float uTime;
				uniform vec3 uSunDir;
				varying vec3 vWorldPos;
				varying vec3 vNormalW;
				varying float vRadial;
				#include <fog_pars_fragment>

				float hash( vec2 p ) {
					return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
				}
				float vnoise( vec2 p ) {
					vec2 i = floor( p );
					vec2 f = fract( p );
					f = f * f * ( 3.0 - 2.0 * f );
					return mix(
						mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ),
						mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ),
						f.y
					);
				}

				void main() {
					vec2 rel = vWorldPos.xz - uCenter;
					float ang = atan( rel.y, rel.x );
					float r = clamp( vRadial, 0.0, 1.0 );

					float macro = vnoise( vWorldPos.xz * 0.025 );
					float med = vnoise( vWorldPos.xz * 0.11 );
					float grit = vnoise( vWorldPos.xz * 0.48 );
					float micro = vnoise( vWorldPos.xz * 1.9 );
					float fbm = macro * 0.42 + med * 0.30 + grit * 0.18 + micro * 0.10;

					// Radial ejecta grooves from ground zero
					float radialStreaks = 0.5 + 0.5 * sin( ang * 26.0 + macro * 3.2 ) * cos( ang * 11.0 - r * 4.5 );
					float slopeBand = smoothstep( 0.45, 0.92, r );

					vec3 glassBlack = vec3( 0.042, 0.040, 0.041 );
					vec3 slagDark = vec3( 0.095, 0.090, 0.088 );
					vec3 ashChar = vec3( 0.175, 0.168, 0.162 );
					vec3 ashDust = vec3( 0.285, 0.275, 0.262 );

					float centerZone = 1.0 - smoothstep( 0.06, 0.42, r );
					vec3 baseCol = mix( slagDark, ashChar, smoothstep( 0.25, 0.78, fbm * 0.78 + radialStreaks * 0.22 ) );
					baseCol = mix( baseCol, ashDust, smoothstep( 0.48, 0.88, fbm ) * slopeBand * 0.65 );
					baseCol = mix( baseCol, glassBlack, centerZone * ( 0.72 + 0.22 * ( 1.0 - grit ) ) );
					// Fine slag and gravel grain
					baseCol *= 0.86 + micro * 0.28;

					vec3 nrm = normalize( vNormalW );
					float sunLit = max( dot( nrm, uSunDir ), 0.0 );
					float hemi = 0.46 + 0.54 * clamp( nrm.y * 0.5 + 0.5, 0.0, 1.0 );
					vec3 col = baseCol * ( hemi * 0.80 + sunLit * 0.82 );

					float crackPattern = abs( vnoise( vWorldPos.xz * 0.11 + vec2( macro * 1.4 ) ) - 0.5 ) * 2.0;
					float cracks = smoothstep( 0.13, 0.015, crackPattern );
					float pulse = 0.85 + 0.15 * sin( uTime * 2.2 + r * 8.0 );
					float heatHere = uHeat * ( centerZone * 0.95 + ( 1.0 - r ) * 0.26 ) * pulse;
					vec3 emberCol = mix( vec3( 0.90, 0.18, 0.02 ), vec3( 1.0, 0.72, 0.24 ), clamp( heatHere, 0.0, 1.0 ) );
					float glowMask = clamp( cracks * heatHere * 1.35 + centerZone * heatHere * 0.35, 0.0, 1.0 );
					col = mix( col, emberCol, glowMask );

					gl_FragColor = vec4( col, 1.0 );
					#include <fog_fragment>
					#include <colorspace_fragment>
				}
			`,
    });
    mat.customProgramCacheKey = () => "nuke-ash-crater-v2";
    return mat;
  }

  // Scorched ground and textured ash conforming to terrain: solidly covers satellite imagery in the blast zone (blastR)
  // and fades smoothly toward the outer radius (ashR), cutting out all craters
  function createAshBlanketMaterial(cx, cz, craterR, blastR, ashR) {
    const craterArr = [];
    for (let i = 0; i < 16; i++) craterArr.push(new THREE.Vector4(0, 0, -1, 0));

    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: true,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -12,
      uniforms: {
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
        uCenter: { value: new THREE.Vector2(cx, cz) },
        uCraterR: { value: craterR },
        uBlastR: { value: blastR },
        uAshR: { value: ashR },
        uHeat: { value: 0.75 },
        uSunDir: { value: new THREE.Vector3(0.45, 0.6, -0.55).normalize() },
        uCraters: { value: craterArr },
        uCraterCount: { value: 0 },
      },
      vertexShader: /* glsl */ `
				varying vec3 vNormalW;
				varying vec2 vWorldXZ;
				#include <fog_pars_vertex>
				void main() {
					vec4 wp = modelMatrix * vec4( position, 1.0 );
					vWorldXZ = wp.xz;
					vNormalW = normalize( mat3( modelMatrix ) * normal );
					vec4 mvPosition = viewMatrix * wp;
					gl_Position = projectionMatrix * mvPosition;
					#include <fog_vertex>
				}
			`,
      fragmentShader: /* glsl */ `
				uniform vec2 uCenter;
				uniform float uCraterR;
				uniform float uBlastR;
				uniform float uAshR;
				uniform float uHeat;
				uniform vec3 uSunDir;
				uniform vec4 uCraters[16];
				uniform int uCraterCount;
				varying vec3 vNormalW;
				varying vec2 vWorldXZ;
				#include <fog_pars_fragment>

				float hash( vec2 p ) {
					return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
				}
				float vnoise( vec2 p ) {
					vec2 i = floor( p );
					vec2 f = fract( p );
					f = f * f * ( 3.0 - 2.0 * f );
					return mix(
						mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ),
						mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ),
						f.y
					);
				}

				void main() {
					// Cut out all craters (including subsequent strikes over older scorch zones)
					for ( int i = 0; i < 16; i ++ ) {
						if ( i >= uCraterCount ) break;
						vec2 cd = vWorldXZ - uCraters[ i ].xy;
						float cr = uCraters[ i ].z * 0.992;
						if ( dot( cd, cd ) < cr * cr ) discard;
					}

					vec2 rel = vWorldXZ - uCenter;
					float dist = length( rel );
					if ( dist < uCraterR * 0.992 || dist > uAshR ) discard;

					float ang = atan( rel.y, rel.x );

					// Multi-scale noise: char patches (~60m), ash drifts (~12m), concrete grit (~2.5m), fine grain (~0.6m)
					float nMacro = vnoise( vWorldXZ * 0.017 );
					float nMed = vnoise( vWorldXZ * 0.082 );
					float nRubble = vnoise( vWorldXZ * 0.38 );
					float nGrit = vnoise( vWorldXZ * 1.55 );
					float fbm = nMacro * 0.40 + nMed * 0.30 + nRubble * 0.19 + nGrit * 0.11;

					// Radial blast-scorch streaks from the shockwave
					float streak = 0.5 + 0.5 * sin( ang * 29.0 + nMacro * 4.2 ) * cos( ang * 13.0 - dist * 0.012 );
					float rBlast = clamp( ( dist - uCraterR ) / max( 1.0, uBlastR - uCraterR ), 0.0, 1.0 );
					float rOuter = clamp( ( dist - uBlastR ) / max( 1.0, uAshR - uBlastR ), 0.0, 1.0 );

					// Palette: charred soot near ground zero -> dark ash and concrete dust in blast zone -> dusty fallout outside
					vec3 scorchDark = vec3( 0.082, 0.078, 0.076 );
					vec3 ashChar = vec3( 0.165, 0.160, 0.155 );
					vec3 ashMid = vec3( 0.275, 0.268, 0.258 );
					vec3 concreteDust = vec3( 0.405, 0.395, 0.380 );

					vec3 col = mix( scorchDark, ashChar, smoothstep( 0.05, 0.55, rBlast * 0.8 + nMacro * 0.35 ) );
					col = mix( col, ashMid, smoothstep( 0.28, 0.78, fbm * 0.78 + streak * 0.22 ) * ( 0.38 + 0.62 * rBlast ) );
					col = mix( col, concreteDust, smoothstep( 0.54, 0.88, nMed * 0.55 + nRubble * 0.45 ) * ( 0.25 + 0.75 * rBlast ) * 0.55 );

					// Dark char spots and fine gravel grit to avoid a flat smoke look
					float charPatch = smoothstep( 0.62, 0.90, nMacro * 0.6 + ( 1.0 - nMed ) * 0.4 ) * ( 1.0 - rOuter );
					col = mix( col, scorchDark * 0.85, charPatch * 0.42 );
					col *= 0.82 + nRubble * 0.20 + nGrit * 0.16;

					vec3 nrm = normalize( vNormalW );
					float sunLit = max( dot( nrm, uSunDir ), 0.0 );
					float hemi = 0.54 + 0.46 * clamp( nrm.y * 0.5 + 0.5, 0.0, 1.0 );
					col *= hemi * 0.74 + sunLit * 0.66;

					// Cooling embers right along the crater rim
					float glow = uHeat * ( 1.0 - smoothstep( 0.0, 0.20, rBlast ) ) * smoothstep( 0.56, 0.88, nMed * 0.6 + nRubble * 0.4 );
					col += vec3( 0.95, 0.26, 0.04 ) * glow * 0.72;

					// Inside blastR: 100% opaque coverage over satellite roofs;
					// outside blastR: organic ragged edge fading into untouched blocks
					float jitter = ( nMacro - 0.5 ) * 0.28 + ( streak - 0.5 ) * 0.16;
					float alpha = 1.0 - smoothstep( 0.02, 0.96, rOuter + jitter * smoothstep( 0.0, 0.25, rOuter ) );
					if ( alpha < 0.01 ) discard;

					gl_FragColor = vec4( col, alpha );
					#include <fog_fragment>
					#include <colorspace_fragment>
				}
			`,
    });
    mat.customProgramCacheKey = () => "nuke-ash-blanket-v2";
    return mat;
  }

  // Material for the terrain-conforming ejecta rim around the crater edge (blends smoothly with crater and ash blanket)
  function createCraterLipMaterial(cx, cz, craterR) {
    const mat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      fog: true,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      polygonOffsetUnits: -16,
      uniforms: {
        ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
        uCenter: { value: new THREE.Vector2(cx, cz) },
        uCraterR: { value: craterR },
        uHeat: { value: 0.85 },
        uSunDir: { value: new THREE.Vector3(0.45, 0.6, -0.55).normalize() },
      },
      vertexShader: /* glsl */ `
				attribute float aAlpha;
				attribute float aRadial;
				varying float vAlpha;
				varying float vRadial;
				varying vec3 vNormalW;
				varying vec2 vWorldXZ;
				#include <fog_pars_vertex>
				void main() {
					vAlpha = aAlpha;
					vRadial = aRadial;
					vec4 wp = modelMatrix * vec4( position, 1.0 );
					vWorldXZ = wp.xz;
					vNormalW = normalize( mat3( modelMatrix ) * normal );
					vec4 mvPosition = viewMatrix * wp;
					gl_Position = projectionMatrix * mvPosition;
					#include <fog_vertex>
				}
			`,
      fragmentShader: /* glsl */ `
				uniform vec2 uCenter;
				uniform float uCraterR;
				uniform float uHeat;
				uniform vec3 uSunDir;
				varying float vAlpha;
				varying float vRadial;
				varying vec3 vNormalW;
				varying vec2 vWorldXZ;
				#include <fog_pars_fragment>

				float hash( vec2 p ) {
					return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
				}
				float vnoise( vec2 p ) {
					vec2 i = floor( p );
					vec2 f = fract( p );
					f = f * f * ( 3.0 - 2.0 * f );
					return mix(
						mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ),
						mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ),
						f.y
					);
				}

				void main() {
					float n1 = vnoise( vWorldXZ * 0.06 );
					float n2 = vnoise( vWorldXZ * 0.32 );
					float n3 = vnoise( vWorldXZ * 1.4 );
					float fbm = n1 * 0.50 + n2 * 0.32 + n3 * 0.18;

					vec3 sootCol = vec3( 0.085, 0.080, 0.078 );
					vec3 rockAsh = vec3( 0.215, 0.205, 0.195 );
					vec3 ridgeDust = vec3( 0.31, 0.298, 0.282 );

					vec3 col = mix( sootCol, rockAsh, smoothstep( 0.20, 0.78, fbm ) );
					col = mix( col, ridgeDust, smoothstep( 0.55, 0.88, fbm ) * ( 1.0 - abs( vRadial - 0.32 ) * 2.0 ) * 0.45 );
					col *= 0.85 + n3 * 0.28;

					vec3 nrm = normalize( vNormalW );
					float sunLit = max( dot( nrm, uSunDir ), 0.0 );
					float hemi = 0.48 + 0.52 * clamp( nrm.y * 0.5 + 0.5, 0.0, 1.0 );
					col *= hemi * 0.78 + sunLit * 0.76;

					float glow = uHeat * ( 1.0 - smoothstep( 0.0, 0.48, vRadial ) ) * smoothstep( 0.58, 0.90, n2 );
					col += vec3( 0.95, 0.26, 0.04 ) * glow * 0.65;

					float a = clamp( vAlpha, 0.0, 1.0 );
					if ( a < 0.01 ) discard;

					gl_FragColor = vec4( col, a );
					#include <fog_fragment>
					#include <colorspace_fragment>
				}
			`,
    });
    mat.customProgramCacheKey = () => "nuke-crater-lip-v1";
    return mat;
  }

  // Build 3D ruins from exact footprints of demolished buildings (removedB.specs):
  // rubble piles and charred foundations near the crater, jagged soot-stained wall shells farther out.
  // Merged into 2 combined meshes (walls + rubble) — only 2 draw calls for hundreds of buildings!
  function buildRuinsFromSpecs(
    world,
    specs,
    cx,
    cz,
    craterR,
    blastR,
    geometries,
    materials,
  ) {
    const anchors = [];
    if (!Array.isArray(specs) || !specs.length) return { meshes: [], anchors };

    const wallPos = [],
      wallNorm = [],
      wallUv = [],
      wallCol = [];
    const rubPos = [],
      rubNorm = [],
      rubUv = [],
      rubCol = [];

    const pushWallTri = (
      ax,
      ay,
      az,
      au,
      av,
      ar,
      ag,
      ab,
      bx,
      by,
      bz,
      bu,
      bv,
      br,
      bg,
      bb,
      cx0,
      cy0,
      cz0,
      cu,
      cv,
      cr,
      cg,
      cb,
      nx,
      ny,
      nz,
    ) => {
      wallPos.push(ax, ay, az, bx, by, bz, cx0, cy0, cz0);
      wallNorm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      wallUv.push(au, av, bu, bv, cu, cv);
      wallCol.push(ar, ag, ab, br, bg, bb, cr, cg, cb);
    };

    const pushRubTri = (
      ax,
      ay,
      az,
      ar,
      ag,
      ab,
      bx,
      by,
      bz,
      br,
      bg,
      bb,
      cx0,
      cy0,
      cz0,
      cr,
      cg,
      cb,
    ) => {
      const e1x = bx - ax,
        e1y = by - ay,
        e1z = bz - az;
      const e2x = cx0 - ax,
        e2y = cy0 - ay,
        e2z = cz0 - az;
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-5) {
        nx /= len;
        ny /= len;
        nz /= len;
      } else {
        nx = 0;
        ny = 1;
        nz = 0;
      }
      if (ny < 0) {
        nx = -nx;
        ny = -ny;
        nz = -nz;
      }

      rubPos.push(ax, ay, az, bx, by, bz, cx0, cy0, cz0);
      rubNorm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      rubUv.push(ax / 10, az / 10, bx / 10, bz / 10, cx0 / 10, cz0 / 10);
      rubCol.push(ar, ag, ab, br, bg, bb, cr, cg, cb);
    };

    const pushRubQuad = (
      ax,
      ay,
      az,
      bx,
      by,
      bz,
      cx0,
      cy0,
      cz0,
      dx,
      dy,
      dz,
      nx,
      ny,
      nz,
      cBot,
      cTop,
    ) => {
      rubPos.push(ax, ay, az, bx, by, bz, cx0, cy0, cz0);
      rubNorm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      rubUv.push(ax / 10, ay / 10, bx / 10, by / 10, cx0 / 10, cy0 / 10);
      rubCol.push(
        cBot,
        cBot * 0.98,
        cBot * 0.96,
        cBot,
        cBot * 0.98,
        cBot * 0.96,
        cTop,
        cTop * 0.98,
        cTop * 0.96,
      );

      rubPos.push(ax, ay, az, cx0, cy0, cz0, dx, dy, dz);
      rubNorm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
      rubUv.push(ax / 10, ay / 10, cx0 / 10, cy0 / 10, dx / 10, dy / 10);
      rubCol.push(
        cBot,
        cBot * 0.98,
        cBot * 0.96,
        cTop,
        cTop * 0.98,
        cTop * 0.96,
        cTop,
        cTop * 0.98,
        cTop * 0.96,
      );
    };

    const safeCraterR = craterR * 1.03;

    for (let sIdx = 0; sIdx < specs.length; sIdx++) {
      const spec = specs[sIdx];
      const outer = spec?.outer;
      if (!outer || outer.length < 3) continue;

      // Building centroid and dimensions
      let sx = 0,
        sz = 0;
      let minX = Infinity,
        maxX = -Infinity,
        minZ = Infinity,
        maxZ = -Infinity;
      for (let i = 0; i < outer.length; i++) {
        const px = outer[i][0],
          pz = outer[i][1];
        sx += px;
        sz += pz;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (pz < minZ) minZ = pz;
        if (pz > maxZ) maxZ = pz;
      }

      const bx = sx / outer.length;
      const bz = sz / outer.length;
      const dx = bx - cx;
      const dz = bz - cz;
      const dist = Math.hypot(dx, dz);
      if (dist < safeCraterR) continue; // vaporized inside the crater

      // Skip buildings whose corners overhang deeply past the crater rim
      let insideCrater = false;
      for (let i = 0; i < outer.length; i++) {
        if (Math.hypot(outer[i][0] - cx, outer[i][1] - cz) < craterR * 0.97) {
          insideCrater = true;
          break;
        }
      }

      if (insideCrater) continue;

      const dirX = dist > 1e-3 ? dx / dist : 1;
      const dirZ = dist > 1e-3 ? dz / dist : 0;
      const u = THREE.MathUtils.clamp(
        (dist - craterR) / Math.max(1, blastR - craterR),
        0,
        1,
      );
      const origH = Math.max(3.2, (spec.top ?? 0) - (spec.ground ?? 0));
      const bRadius = Math.max(4, Math.hypot(maxX - minX, maxZ - minZ) * 0.5);
      const bSeed = hash2(bx * 0.13, bz * 0.13);

      // Rubble pile height inside the building footprint (proportional to original floor count)
      const moundPeak =
        u < 0.36
          ? THREE.MathUtils.clamp(1.2 + origH * 0.12 + bSeed * 1.6, 1.1, 5.4)
          : THREE.MathUtils.clamp(0.95 + origH * 0.08 + bSeed * 1.1, 0.95, 3.8);
      const edgeH = THREE.MathUtils.clamp(
        0.5 + origH * 0.025 + bSeed * 0.55,
        0.5,
        1.75,
      );

      // Soot tint: darker near the crater, dusty concrete toward the outer edge
      const rubShadeBase = THREE.MathUtils.lerp(0.44, 0.74, u);
      const rubShadePeak = Math.min(0.95, rubShadeBase * 1.22);

      // 1. Rubble/foundation covering the exact building polygon (hides satellite roofs completely)
      const contour = outer.map((p) => new THREE.Vector2(p[0], p[1]));
      const holes = (spec.holes || []).map((h) =>
        h.map((p) => new THREE.Vector2(p[0], p[1])),
      );
      let faces = [];
      try {
        faces = THREE.ShapeUtils.triangulateShape(contour, holes);
      } catch {
        faces = [];
      }

      if (faces.length) {
        const all = contour.concat(...holes);
        const vertY = new Float32Array(all.length);
        for (let i = 0; i < all.length; i++) {
          const px = all[i].x,
            pz = all[i].y;
          const gy = world.baseHeightAt(px, pz);
          const j = hash2(px * 0.31, pz * 0.31);
          vertY[i] = gy + edgeH * (0.72 + j * 0.56);
        }

        for (let fIdx = 0; fIdx < faces.length; fIdx++) {
          let [i0, i1, i2] = faces[fIdx];
          const p0 = all[i0],
            p1 = all[i1],
            p2 = all[i2];
          const cross =
            (p1.x - p0.x) * (p2.y - p0.y) - (p1.y - p0.y) * (p2.x - p0.x);
          if (cross > 0) [i1, i2] = [i2, i1];
          const a = all[i0],
            b = all[i1],
            c = all[i2];
          const ax = a.x - cx,
            ay = vertY[i0],
            az = a.y - cz;
          const bpx = b.x - cx,
            bpy = vertY[i1],
            bpz = b.y - cz;
          const cpx = c.x - cx,
            cpy = vertY[i2],
            cpz = c.y - cz;

          const triArea = Math.abs(cross) * 0.5;
          const cEdge =
            rubShadeBase * (0.85 + 0.25 * hash2(a.x * 0.17, a.y * 0.17));

          if (triArea > 14) {
            // Subdivide large triangles through a raised centroid for a volumetric rubble mound without gaps
            const mxW = (a.x + b.x + c.x) / 3;
            const mzW = (a.y + b.y + c.y) / 3;
            const mNoise = 0.62 + 0.38 * hash2(mxW * 0.21, mzW * 0.21);
            const my = world.baseHeightAt(mxW, mzW) + moundPeak * mNoise;
            const mx = mxW - cx,
              mz = mzW - cz;
            const cPeak = rubShadePeak * (0.88 + 0.22 * mNoise);

            pushRubTri(
              ax,
              ay,
              az,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              bpx,
              bpy,
              bpz,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              mx,
              my,
              mz,
              cPeak,
              cPeak * 0.98,
              cPeak * 0.95,
            );
            pushRubTri(
              bpx,
              bpy,
              bpz,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              cpx,
              cpy,
              cpz,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              mx,
              my,
              mz,
              cPeak,
              cPeak * 0.98,
              cPeak * 0.95,
            );
            pushRubTri(
              cpx,
              cpy,
              cpz,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              ax,
              ay,
              az,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              mx,
              my,
              mz,
              cPeak,
              cPeak * 0.98,
              cPeak * 0.95,
            );
          } else {
            pushRubTri(
              ax,
              ay,
              az,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              bpx,
              bpy,
              bpz,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
              cpx,
              cpy,
              cpz,
              cEdge,
              cEdge * 0.98,
              cEdge * 0.95,
            );
          }
        }
      }

      // Perimeter foundation skirt (extends into the ground on slopes so rubble does not float)
      const areaSign = ringArea(outer) >= 0 ? 1 : -1;
      for (let i = 0, n = outer.length; i < n; i++) {
        const p0 = outer[i];
        const p1 = outer[(i + 1) % n];
        const ex = p1[0] - p0[0];
        const ez = p1[1] - p0[1];
        const len = Math.hypot(ex, ez);
        if (len < 0.05) continue;

        const nx = areaSign * (ez / len);
        const nz = areaSign * (-ex / len);
        const g0 = world.baseHeightAt(p0[0], p0[1]);
        const g1 = world.baseHeightAt(p1[0], p1[1]);
        const y0Top =
          g0 + edgeH * (0.72 + hash2(p0[0] * 0.31, p0[1] * 0.31) * 0.56);
        const y1Top =
          g1 + edgeH * (0.72 + hash2(p1[0] * 0.31, p1[1] * 0.31) * 0.56);
        const x0 = p0[0] - cx,
          z0 = p0[1] - cz;
        const x1 = p1[0] - cx,
          z1 = p1[1] - cz;

        if (areaSign > 0) {
          pushRubQuad(
            x0,
            g0 - 0.85,
            z0,
            x1,
            g1 - 0.85,
            z1,
            x1,
            y1Top,
            z1,
            x0,
            y0Top,
            z0,
            nx,
            0,
            nz,
            rubShadeBase * 0.62,
            rubShadeBase * 0.92,
          );
        } else {
          pushRubQuad(
            x1,
            g1 - 0.85,
            z1,
            x0,
            g0 - 0.85,
            z0,
            x0,
            y0Top,
            z0,
            x1,
            y1Top,
            z1,
            nx,
            0,
            nz,
            rubShadeBase * 0.62,
            rubShadeBase * 0.92,
          );
        }
      }

      // 2. Jagged wall shells (in the middle/outer zone and tall buildings closer to ground zero)
      const wantWalls =
        u >= 0.3 ? origH >= 4.5 || u >= 0.48 : origH >= 15 && u >= 0.14;
      if (wantWalls) {
        const surviveFrac =
          u < 0.3
            ? THREE.MathUtils.lerp(0.1, 0.2, (u - 0.14) / 0.16)
            : THREE.MathUtils.lerp(
                0.18,
                0.54,
                THREE.MathUtils.smoothstep(u, 0.3, 1.0),
              );
        const maxWallH = THREE.MathUtils.clamp(
          origH * surviveFrac,
          2.4,
          Math.min(origH * 0.72, 22.0),
        );

        // Soot-darkened shade of the original building
        tmpC.setHex(typeof spec.color === "number" ? spec.color : 0x7a7672);
        const scorchK = THREE.MathUtils.lerp(0.38, 0.68, u);
        const wallR = (tmpC.r * 0.38 + 0.42) * scorchK;
        const wallG = (tmpC.g * 0.38 + 0.41) * scorchK;
        const wallB = (tmpC.b * 0.38 + 0.39) * scorchK;

        let perimU = 0;
        for (let i = 0, n = outer.length; i < n; i++) {
          const p0 = outer[i];
          const p1 = outer[(i + 1) % n];
          const ex = p1[0] - p0[0];
          const ez = p1[1] - p0[1];
          const edgeLen = Math.hypot(ex, ez);
          if (edgeLen < 0.3) continue;

          const nx = areaSign * (ez / edgeLen);
          const nz = areaSign * (-ex / edgeLen);
          // Blast-facing walls are sheared lower; leeward walls stand taller
          const blastFace = nx * -dirX + nz * -dirZ;
          const blastMul = THREE.MathUtils.clamp(
            1.0 - Math.max(0, blastFace) * (0.62 - u * 0.26),
            0.16,
            1.12,
          );

          const nSeg = Math.min(8, Math.max(1, Math.ceil(edgeLen / 7.0)));
          for (let k = 0; k < nSeg; k++) {
            const t0 = k / nSeg;
            const t1 = (k + 1) / nSeg;
            const wx0 = p0[0] + ex * t0,
              wz0 = p0[1] + ez * t0;
            const wx1 = p0[0] + ex * t1,
              wz1 = p0[1] + ez * t1;
            const segLen = edgeLen / nSeg;

            // Breaches in walls on the blast-facing side
            const segHash = hash2((wx0 + wx1) * 0.19, (wz0 + wz1) * 0.19);
            const breached =
              (blastFace > 0.25 && segHash < 0.58 - u * 0.32) ||
              (u < 0.34 && segHash < 0.45);
            if (breached) {
              perimU += segLen;
              continue;
            }

            const corner0 = k === 0 ? 1.18 : 0.88;
            const corner1 = k + 1 === nSeg ? 1.18 : 0.88;
            const j0 = 0.45 + 0.72 * hash2(wx0 * 0.27, wz0 * 0.27);
            const j1 = 0.45 + 0.72 * hash2(wx1 * 0.27, wz1 * 0.27);

            const h0 = Math.max(
              edgeH + 0.3,
              Math.min(maxWallH * 1.15, maxWallH * blastMul * corner0 * j0),
            );
            const h1 = Math.max(
              edgeH + 0.3,
              Math.min(maxWallH * 1.15, maxWallH * blastMul * corner1 * j1),
            );

            const g0 = world.baseHeightAt(wx0, wz0);
            const g1 = world.baseHeightAt(wx1, wz1);
            const lx0 = wx0 - cx,
              lz0 = wz0 - cz;
            const lx1 = wx1 - cx,
              lz1 = wz1 - cz;
            const y0b = g0 - 0.75,
              y1b = g1 - 0.75;
            const y0t = g0 + h0,
              y1t = g1 + h1;

            const u0 = perimU / 12.0;
            const u1 = (perimU + segLen) / 12.0;
            const v0t = h0 / 12.0;
            const v1t = h1 / 12.0;

            // Soot gradient: darker near the ground and along the broken top edge
            const botDark = 0.52;
            const topDark = 0.74;
            const br0 = wallR * botDark,
              bg0 = wallG * botDark,
              bb0 = wallB * botDark;
            const tr0 = wallR * topDark,
              tg0 = wallG * topDark,
              tb0 = wallB * topDark;

            pushWallTri(
              lx0,
              y0b,
              lz0,
              u0,
              0,
              br0,
              bg0,
              bb0,
              lx1,
              y1b,
              lz1,
              u1,
              0,
              br0,
              bg0,
              bb0,
              lx1,
              y1t,
              lz1,
              u1,
              v1t,
              tr0,
              tg0,
              tb0,
              nx,
              0,
              nz,
            );
            pushWallTri(
              lx0,
              y0b,
              lz0,
              u0,
              0,
              br0,
              bg0,
              bb0,
              lx1,
              y1t,
              lz1,
              u1,
              v1t,
              tr0,
              tg0,
              tb0,
              lx0,
              y0t,
              lz0,
              u0,
              v0t,
              tr0,
              tg0,
              tb0,
              nx,
              0,
              nz,
            );

            perimU += segLen;
          }
        }
      }

      anchors.push({
        x: bx - cx,
        z: bz - cz,
        y: world.baseHeightAt(bx, bz) + moundPeak * 0.7,
        origH,
        radius: bRadius,
        dirX,
        dirZ,
        u,
      });
    }

    const meshes = [];
    const tex = getRuinTextures();

    if (rubPos.length) {
      const rubGeo = new THREE.BufferGeometry();
      rubGeo.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(rubPos, 3),
      );
      rubGeo.setAttribute(
        "normal",
        new THREE.Float32BufferAttribute(rubNorm, 3),
      );
      rubGeo.setAttribute("uv", new THREE.Float32BufferAttribute(rubUv, 2));
      rubGeo.setAttribute("color", new THREE.Float32BufferAttribute(rubCol, 3));
      rubGeo.computeBoundingSphere();

      const rubMat = new THREE.MeshLambertMaterial({
        map: tex.rubble,
        color: 0xffffff,
        vertexColors: true,
      });
      geometries.push(rubGeo);
      materials.push(rubMat);

      const rubMesh = new THREE.Mesh(rubGeo, rubMat);
      rubMesh.name = "nuke-ruin-rubble";
      meshes.push(rubMesh);
    }

    if (wallPos.length) {
      const wallGeo = new THREE.BufferGeometry();
      wallGeo.setAttribute(
        "position",
        new THREE.Float32BufferAttribute(wallPos, 3),
      );
      wallGeo.setAttribute(
        "normal",
        new THREE.Float32BufferAttribute(wallNorm, 3),
      );
      wallGeo.setAttribute("uv", new THREE.Float32BufferAttribute(wallUv, 2));
      wallGeo.setAttribute(
        "color",
        new THREE.Float32BufferAttribute(wallCol, 3),
      );
      wallGeo.computeBoundingSphere();

      const wallMat = new THREE.MeshLambertMaterial({
        map: tex.wall,
        color: 0xffffff,
        vertexColors: true,
        side: THREE.DoubleSide,
      });
      geometries.push(wallGeo);
      materials.push(wallMat);

      const wallMesh = new THREE.Mesh(wallGeo, wallMat);
      wallMesh.name = "nuke-ruin-walls";
      meshes.push(wallMesh);
    }

    return { meshes, anchors };
  }

  // Aftermath step 1: crater, terrain-conforming ash blanket (no gaps), and ejecta rim
  function createAshAftermath(
    world,
    cx,
    cz,
    craterR,
    blastR,
    ashR,
    craterMesh,
    craterAshMat,
    blanketMat,
    lipMat,
  ) {
    const geometries = [];
    const materials = [];
    const instanced = [];
    const group = new THREE.Group();
    group.name = "nuke-scorch";
    group.position.set(cx, 0, cz);

    if (craterMesh) {
      const prevMat = craterMesh.material;
      craterMesh.material = craterAshMat;
      if (prevMat && typeof prevMat.dispose === "function") prevMat.dispose();
    } else {
      materials.push(craterAshMat);
    }

    // 1. Ash blanket aligned to the HeightField grid (no gaps, 100% satellite coverage inside blastR)
    syncCratersOnMaterial(blanketMat, world.raw?.collision?.ground?.craters);
    const blanketGeo = buildTerrainAshSurface(world, cx, cz, craterR, ashR);
    geometries.push(blanketGeo);
    materials.push(blanketMat);
    const blanketMesh = new THREE.Mesh(blanketGeo, blanketMat);
    blanketMesh.name = "nuke-ash-blanket";
    blanketMesh.renderOrder = 5;
    group.add(blanketMesh);

    // 2. Dense terrain-conforming ejecta rim along the crater edge (5-9 m ring spacing, no gaps)
    const lipH = Math.min(4.6, Math.max(2.0, craterR * 0.032));
    const lipRings = [
      { r: craterR * 0.96, a: 1.0, t: 0.0, dy: 0.08, inner: true },
      { r: craterR * 0.995, a: 1.0, t: 0.14, dy: lipH * 0.64 },
      { r: craterR * 1.035, a: 1.0, t: 0.28, dy: lipH },
      { r: craterR * 1.08, a: 1.0, t: 0.44, dy: lipH * 0.72 },
      { r: craterR * 1.14, a: 0.96, t: 0.64, dy: lipH * 0.34 },
      { r: craterR * 1.21, a: 0.54, t: 0.84, dy: 0.24 },
      { r: craterR * 1.28, a: 0.0, t: 1.0, dy: 0.16 },
    ];
    const lipGeo = buildPolarSurface(
      cx,
      cz,
      lipRings,
      72,
      (wx, wz, ring, ang) => {
        if (ring.inner) return world.heightAt(wx, wz) + ring.dy;
        const ridgeVar =
          ring.dy > 0.4
            ? 0.74 + 0.26 * Math.sin(ang * 7 + 0.6) * Math.cos(ang * 3)
            : 1.0;
        return world.baseHeightAt(wx, wz) + ring.dy * ridgeVar;
      },
      false,
    );
    geometries.push(lipGeo);
    materials.push(lipMat);
    const lipMesh = new THREE.Mesh(lipGeo, lipMat);
    lipMesh.name = "nuke-crater-lip";
    lipMesh.renderOrder = 6;
    group.add(lipMesh);

    world.group.add(group);

    const entry = {
      group,
      geometries,
      materials,
      instanced,
      craterAshMat,
      blanketMat,
      lipMat,
      rubbleMat: null,
      smokePuffs: [],
    };
    scorches.push(entry);
    while (scorches.length > MAX_SCORCHES) disposeScorch(scorches.shift());
    return entry;
  }

  // Aftermath step 2 (next frame under flash): 3D ruins on building footprints, concrete slabs/rubble, and rising smoke plumes
  function populateRuinsAndDebris(
    world,
    entry,
    specs,
    cx,
    cz,
    craterR,
    blastR,
  ) {
    if (!entry || !entry.group.parent) return;

    const { group, geometries, materials, instanced } = entry;

    // 1. 3D ruins on real footprints of demolished buildings
    const ruins = buildRuinsFromSpecs(
      world,
      specs,
      cx,
      cz,
      craterR,
      blastR,
      geometries,
      materials,
    );
    for (const m of ruins.meshes) group.add(m);

    // 2. Concrete slabs and rubble chunks anchored to ruined buildings and the crater rim (instead of random black dots)
    const anchors = ruins.anchors;
    const tex = getRuinTextures();
    const slabGeo = new THREE.BoxGeometry(1.0, 1.0, 1.0);
    const slabMat = new THREE.MeshLambertMaterial({
      map: tex.rubble,
      color: 0xffffff,
      emissive: 0x240d04,
      emissiveIntensity: 0.35,
    });
    geometries.push(slabGeo);
    materials.push(slabMat);
    entry.rubbleMat = slabMat;

    const SLAB_COUNT = anchors.length
      ? Math.min(260, Math.max(110, anchors.length * 2))
      : 90;
    const slabMesh = new THREE.InstancedMesh(slabGeo, slabMat, SLAB_COUNT);
    slabMesh.name = "nuke-rubble-slabs";
    instanced.push(slabMesh);

    const rimCount = Math.min(44, Math.floor(SLAB_COUNT * 0.25));
    for (let i = 0; i < SLAB_COUNT; i++) {
      let lx, lz, sx, sy, sz, shade;
      if (i < rimCount || !anchors.length) {
        // Large rock chunks embedded into the ejecta rim around the crater edge
        const ang =
          (i / Math.max(1, rimCount)) * Math.PI * 2 +
          (Math.random() - 0.5) * 0.35;
        const rad = craterR * (0.99 + Math.random() * 0.22);
        lx = Math.cos(ang) * rad;
        lz = Math.sin(ang) * rad;
        sx = 2.0 + Math.random() * 4.4;
        sy = 0.65 + Math.random() * 1.6;
        sz = 1.8 + Math.random() * 4.0;
        shade = 0.36 + Math.random() * 0.2;
      } else {
        // Concrete slab debris on top of ruins and on the leeward side (carried by the shockwave)
        const anc = anchors[(i - rimCount) % anchors.length];
        const spread = anc.radius * (0.25 + Math.random() * 0.95);
        const ang = Math.random() * Math.PI * 2;
        const push =
          (2 + Math.random() * (6 + anc.origH * 0.35)) * (1.15 - anc.u * 0.5);
        lx = anc.x + Math.cos(ang) * spread + anc.dirX * push;
        lz = anc.z + Math.sin(ang) * spread + anc.dirZ * push;
        // Prevent slabs from landing inside the crater itself
        const d = Math.hypot(lx, lz);
        if (d < craterR * 1.02) {
          const k = (craterR * 1.04) / Math.max(1, d);
          lx *= k;
          lz *= k;
        }

        const isSlab = Math.random() < 0.65;
        sx = isSlab ? 1.8 + Math.random() * 4.6 : 1.1 + Math.random() * 2.5;
        sy = isSlab ? 0.32 + Math.random() * 0.72 : 0.8 + Math.random() * 1.9;
        sz = isSlab ? 1.6 + Math.random() * 4.2 : 1.1 + Math.random() * 2.5;
        shade =
          THREE.MathUtils.lerp(0.44, 0.78, anc.u) *
          (0.82 + Math.random() * 0.32);
      }

      const ly = world.baseHeightAt(cx + lx, cz + lz);
      tmpV2.set(lx, ly + sy * 0.35 + 0.15, lz);
      tmpEuler.set(
        (Math.random() - 0.5) * 0.65,
        Math.random() * 6.28,
        (Math.random() - 0.5) * 0.65,
      );
      tmpQ.setFromEuler(tmpEuler);
      tmpS.set(sx, sy, sz);
      tmpM.compose(tmpV2, tmpQ, tmpS);
      slabMesh.setMatrixAt(i, tmpM);
      tmpC.setRGB(shade, shade * 0.98, shade * 0.95);
      slabMesh.setColorAt(i, tmpC);
    }

    slabMesh.instanceMatrix.needsUpdate = true;
    if (slabMesh.instanceColor) slabMesh.instanceColor.needsUpdate = true;
    group.add(slabMesh);

    // 3. Smoldering smoke plumes rising from the largest ruined buildings and crater rim
    const smokeGeo = new THREE.IcosahedronGeometry(1.0, 1);
    const smokeMat = new THREE.MeshLambertMaterial({
      color: 0x565350,
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
    });
    geometries.push(smokeGeo);
    materials.push(smokeMat);

    const sortedAnchors = anchors.toSorted(
      (a, b) => b.origH * b.radius - a.origH * a.radius,
    );
    const PUFF_COUNT = 18;
    for (let i = 0; i < PUFF_COUNT; i++) {
      const mesh = new THREE.Mesh(smokeGeo, smokeMat);
      mesh.renderOrder = 7;
      let sx, sz, gy;
      if (i >= 4 && sortedAnchors.length) {
        const anc = sortedAnchors[(i - 4) % sortedAnchors.length];
        sx = anc.x + (Math.random() - 0.5) * Math.min(12, anc.radius * 0.5);
        sz = anc.z + (Math.random() - 0.5) * Math.min(12, anc.radius * 0.5);
        gy = anc.y;
      } else {
        const ang = (i / 4) * Math.PI * 2 + Math.random() * 0.6;
        const rad = craterR * (0.25 + Math.random() * 0.65);
        sx = Math.cos(ang) * rad;
        sz = Math.sin(ang) * rad;
        gy = world.heightAt(cx + sx, cz + sz);
      }

      group.add(mesh);
      entry.smokePuffs.push({
        mesh,
        x0: sx,
        y0: gy,
        z0: sz,
        phase: i / PUFF_COUNT,
        maxH: 60 + Math.random() * 75,
        rad0: 12 + Math.random() * 16,
      });
    }
  }

  // Build mushroom cloud, shockwave, and flying burning debris (pre-built ahead of time to avoid frame hitches)
  function buildExplosionObjects(
    cx,
    baseY,
    cz,
    R,
    geometries,
    materials,
    instanced,
  ) {
    const exp = new THREE.Group();
    exp.position.set(cx, baseY, cz);

    const coreGeo = new THREE.SphereGeometry(1, 24, 16);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1.0,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const core = new THREE.Mesh(coreGeo, coreMat);
    geometries.push(coreGeo);
    materials.push(coreMat);
    exp.add(core);

    const fireballGeo = new THREE.SphereGeometry(1, 30, 20);
    const fireballMat = createCloudShaderMaterial({
      heat: 1.25,
      ember: 1.0,
      opacity: 0.98,
      flowSpeed: 1.9,
      dispAmp: 0.14,
    });
    const fireball = new THREE.Mesh(fireballGeo, fireballMat);
    geometries.push(fireballGeo);
    materials.push(fireballMat);
    exp.add(fireball);

    const shockGeo = new THREE.SphereGeometry(
      1,
      36,
      18,
      0,
      Math.PI * 2,
      0,
      Math.PI * 0.5,
    );
    const shockMat = createShockDomeMaterial();
    const shockDome = new THREE.Mesh(shockGeo, shockMat);
    geometries.push(shockGeo);
    materials.push(shockMat);
    exp.add(shockDome);

    const dustRingGeo = new THREE.TorusGeometry(1, 0.11, 12, 48);
    dustRingGeo.rotateX(Math.PI / 2);
    const dustRingMat = createCloudShaderMaterial({
      heat: 0.35,
      ember: 0.3,
      opacity: 0.78,
      flowSpeed: 2.2,
      dispAmp: 0.04,
    });
    dustRingMat.depthWrite = false;
    const dustRing = new THREE.Mesh(dustRingGeo, dustRingMat);
    dustRing.position.y = 6;
    geometries.push(dustRingGeo);
    materials.push(dustRingMat);
    exp.add(dustRing);

    const stemGeo = new THREE.CylinderGeometry(0.65, 1.35, 1.0, 24, 10, false);
    stemGeo.translate(0, 0.5, 0);
    const stemMat = createCloudShaderMaterial({
      heat: 0.78,
      ember: 0.85,
      opacity: 0.96,
      flowSpeed: 1.6,
      dispAmp: 0.08,
    });
    const stem = new THREE.Mesh(stemGeo, stemMat);
    geometries.push(stemGeo);
    materials.push(stemMat);
    exp.add(stem);

    const skirtGeo = new THREE.TorusGeometry(1.0, 0.34, 12, 40);
    skirtGeo.rotateX(Math.PI / 2);
    const skirtMat = createCloudShaderMaterial({
      heat: 0.22,
      ember: 0.35,
      opacity: 0.85,
      flowSpeed: 1.1,
      dispAmp: 0.1,
    });
    const skirt = new THREE.Mesh(skirtGeo, skirtMat);
    skirt.position.y = R * 0.08;
    geometries.push(skirtGeo);
    materials.push(skirtMat);
    exp.add(skirt);

    const capGroup = new THREE.Group();
    const capMat = createCloudShaderMaterial({
      heat: 1.05,
      ember: 0.95,
      opacity: 0.97,
      flowSpeed: 1.3,
      dispAmp: 0.15,
    });
    materials.push(capMat);

    const capTorusGeo = new THREE.TorusGeometry(0.82, 0.42, 18, 44);
    capTorusGeo.rotateX(Math.PI / 2);
    geometries.push(capTorusGeo);
    capGroup.add(new THREE.Mesh(capTorusGeo, capMat));

    const capDomeGeo = new THREE.SphereGeometry(
      0.95,
      28,
      16,
      0,
      Math.PI * 2,
      0,
      Math.PI * 0.65,
    );
    capDomeGeo.scale(1.05, 0.68, 1.05);
    capDomeGeo.translate(0, 0.14, 0);
    geometries.push(capDomeGeo);
    capGroup.add(new THREE.Mesh(capDomeGeo, capMat));

    const lobeGeo = new THREE.IcosahedronGeometry(0.42, 2);
    geometries.push(lobeGeo);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      const lobe = new THREE.Mesh(lobeGeo, capMat);
      const rr = 0.86 + (i % 2) * 0.1;
      lobe.position.set(
        Math.cos(a) * rr,
        -0.04 + ((i % 3) - 1) * 0.06,
        Math.sin(a) * rr,
      );
      lobe.scale.set(1.15, 0.82, 1.15);
      capGroup.add(lobe);
    }

    exp.add(capGroup);

    const wilsonGeo = new THREE.TorusGeometry(1.0, 0.13, 10, 44);
    wilsonGeo.rotateX(Math.PI / 2);
    const wilsonMat = new THREE.MeshLambertMaterial({
      color: 0xf4f6f8,
      emissive: 0x333840,
      transparent: true,
      opacity: 0,
      depthWrite: false,
    });
    const wilson = new THREE.Mesh(wilsonGeo, wilsonMat);
    geometries.push(wilsonGeo);
    materials.push(wilsonMat);
    exp.add(wilson);

    const DEBRIS_COUNT = 140;
    const debrisGeo = new THREE.DodecahedronGeometry(1.6, 0);
    const debrisMat = new THREE.MeshLambertMaterial({
      color: 0x453d38,
      emissive: 0xff5a12,
      emissiveIntensity: 1.5,
    });
    geometries.push(debrisGeo);
    materials.push(debrisMat);
    const debrisMesh = new THREE.InstancedMesh(
      debrisGeo,
      debrisMat,
      DEBRIS_COUNT,
    );
    debrisMesh.frustumCulled = false;
    instanced.push(debrisMesh);
    exp.add(debrisMesh);

    const debris = [];
    for (let i = 0; i < DEBRIS_COUNT; i++) {
      const ang = Math.random() * Math.PI * 2;
      const r0 = Math.random() * R * 0.9;
      const speedR = 45 + Math.random() * 175;
      const speedY = 50 + Math.random() * 165;
      debris.push({
        x: Math.cos(ang) * r0,
        y: 3 + Math.random() * 25,
        z: Math.sin(ang) * r0,
        vx: Math.cos(ang) * speedR,
        vy: speedY,
        vz: Math.sin(ang) * speedR,
        rx: Math.random() * 6.28,
        ry: Math.random() * 6.28,
        rz: Math.random() * 6.28,
        wx: (Math.random() - 0.5) * 7,
        wy: (Math.random() - 0.5) * 7,
        wz: (Math.random() - 0.5) * 7,
        sx: 0.7 + Math.random() * 2.4,
        sy: 0.6 + Math.random() * 1.9,
        sz: 0.7 + Math.random() * 2.4,
        landed: false,
      });
    }

    const ASH_COUNT = 120;
    const ashGeo = new THREE.PlaneGeometry(1.5, 1.5);
    const ashMat = new THREE.MeshBasicMaterial({
      color: 0xffb266,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    geometries.push(ashGeo);
    materials.push(ashMat);
    const ashMesh = new THREE.InstancedMesh(ashGeo, ashMat, ASH_COUNT);
    ashMesh.frustumCulled = false;
    instanced.push(ashMesh);
    exp.add(ashMesh);

    const ash = [];
    for (let i = 0; i < ASH_COUNT; i++) {
      const ang = Math.random() * Math.PI * 2;
      const rad = Math.random() * R * 2.4;
      ash.push({
        x: Math.cos(ang) * rad,
        y: 8 + Math.random() * (R * 1.8),
        z: Math.sin(ang) * rad,
        vx: (Math.random() - 0.3) * 16,
        vy: 4 + Math.random() * 24,
        vz: (Math.random() - 0.5) * 16,
        phase: Math.random() * 6.28,
        sc: 0.6 + Math.random() * 1.6,
      });
    }

    exp.visible = false;
    return {
      group: exp,
      core,
      coreMat,
      fireball,
      fireballMat,
      shockDome,
      shockMat,
      dustRing,
      dustRingMat,
      stem,
      stemMat,
      skirt,
      skirtMat,
      capGroup,
      capMat,
      wilson,
      wilsonMat,
      debrisMesh,
      debrisMat,
      debris,
      ashMesh,
      ashMat,
      ash,
    };
  }

  // Procedural audio: bomber roar + siren + falling bomb whistle + detonation + shockwave
  function createNukeAudio(dropTime, impactTime) {
    const ctx = api.audio?.ctx;
    const bus = api.audio?.sfxBus;
    if (!ctx || !bus) return null;

    const nodes = [];
    const track = (node) => {
      nodes.push(node);
      return node;
    };

    let noiseBuf = api.audio.noise;
    if (!noiseBuf) {
      const len = ctx.sampleRate * 2;
      noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = noiseBuf.getChannelData(0);
      let b = 0;
      for (let i = 0; i < len; i++) {
        b = 0.96 * b + 0.04 * (Math.random() * 2 - 1);
        d[i] = b * 5 + (Math.random() * 2 - 1) * 0.1;
      }
    }

    const now = ctx.currentTime;

    // Bomber turbine roar
    const jetNoise = track(ctx.createBufferSource());
    jetNoise.buffer = noiseBuf;
    jetNoise.loop = true;
    const jetFilter = track(ctx.createBiquadFilter());
    jetFilter.type = "bandpass";
    jetFilter.frequency.setValueAtTime(340, now);
    jetFilter.frequency.linearRampToValueAtTime(640, now + dropTime);
    jetFilter.frequency.exponentialRampToValueAtTime(180, now + dropTime + 4.8);
    jetFilter.Q.value = 0.7;

    const jetGain = track(ctx.createGain());
    jetGain.gain.setValueAtTime(0.001, now);
    jetGain.gain.linearRampToValueAtTime(0.34, now + dropTime);
    jetGain.gain.linearRampToValueAtTime(0.24, now + impactTime);
    jetGain.gain.exponentialRampToValueAtTime(0.0001, now + dropTime + 5.2);

    jetNoise.connect(jetFilter).connect(jetGain).connect(bus);
    jetNoise.start(now);
    jetNoise.stop(now + dropTime + 5.4);

    const engOsc = track(ctx.createOscillator());
    engOsc.type = "sawtooth";
    engOsc.frequency.setValueAtTime(78, now);
    engOsc.frequency.linearRampToValueAtTime(84, now + dropTime);
    engOsc.frequency.linearRampToValueAtTime(58, now + dropTime + 4.5);
    const engFilt = track(ctx.createBiquadFilter());
    engFilt.type = "lowpass";
    engFilt.frequency.value = 190;
    const engGain = track(ctx.createGain());
    engGain.gain.setValueAtTime(0.001, now);
    engGain.gain.linearRampToValueAtTime(0.14, now + dropTime);
    engGain.gain.exponentialRampToValueAtTime(0.0001, now + dropTime + 5.0);
    engOsc.connect(engFilt).connect(engGain).connect(bus);
    engOsc.start(now);
    engOsc.stop(now + dropTime + 5.2);

    // Approach warning siren
    const sirenGain = track(ctx.createGain());
    sirenGain.gain.setValueAtTime(0.001, now);
    sirenGain.gain.linearRampToValueAtTime(0.11, now + 0.35);
    sirenGain.gain.setValueAtTime(0.11, now + dropTime - 0.35);
    sirenGain.gain.exponentialRampToValueAtTime(0.0001, now + dropTime + 0.1);

    const sirenFilter = track(ctx.createBiquadFilter());
    sirenFilter.type = "bandpass";
    sirenFilter.frequency.value = 660;
    sirenFilter.Q.value = 1.8;
    sirenFilter.connect(sirenGain).connect(bus);

    const siren = track(ctx.createOscillator());
    siren.type = "triangle";
    siren.frequency.setValueAtTime(360, now);
    siren.frequency.linearRampToValueAtTime(700, now + dropTime * 0.55);
    siren.frequency.linearRampToValueAtTime(460, now + dropTime);
    siren.connect(sirenFilter);
    siren.start(now);
    siren.stop(now + dropTime + 0.15);

    return {
      playWhistle(fallDur) {
        try {
          const t = ctx.currentTime;
          const wGain = track(ctx.createGain());
          wGain.gain.setValueAtTime(0.001, t);
          wGain.gain.linearRampToValueAtTime(0.12, t + 0.25);
          wGain.gain.exponentialRampToValueAtTime(
            0.28,
            t + Math.max(0.3, fallDur - 0.08),
          );
          wGain.gain.exponentialRampToValueAtTime(0.0001, t + fallDur + 0.03);
          wGain.connect(bus);

          const w1 = track(ctx.createOscillator());
          w1.type = "sine";
          w1.frequency.setValueAtTime(1620, t);
          w1.frequency.exponentialRampToValueAtTime(215, t + fallDur);
          w1.connect(wGain);
          w1.start(t);
          w1.stop(t + fallDur + 0.05);

          const w2Gain = track(ctx.createGain());
          w2Gain.gain.setValueAtTime(0.001, t);
          w2Gain.gain.exponentialRampToValueAtTime(
            0.075,
            t + Math.max(0.3, fallDur - 0.1),
          );
          w2Gain.gain.exponentialRampToValueAtTime(0.0001, t + fallDur + 0.03);
          w2Gain.connect(bus);

          const w2 = track(ctx.createOscillator());
          w2.type = "triangle";
          w2.frequency.setValueAtTime(3240, t);
          w2.frequency.exponentialRampToValueAtTime(430, t + fallDur);
          w2.connect(w2Gain);
          w2.start(t);
          w2.stop(t + fallDur + 0.05);

          api.audio?.click?.(520, 0.07, 0.32);
        } catch {
          /* ignore */
        }
      },
      playDetonation() {
        try {
          const t = ctx.currentTime;
          const subOsc = track(ctx.createOscillator());
          subOsc.type = "sine";
          subOsc.frequency.setValueAtTime(108, t);
          subOsc.frequency.exponentialRampToValueAtTime(22, t + 3.0);
          const subGain = track(ctx.createGain());
          subGain.gain.setValueAtTime(0.74, t);
          subGain.gain.exponentialRampToValueAtTime(0.001, t + 3.4);
          subOsc.connect(subGain).connect(bus);
          subOsc.start(t);
          subOsc.stop(t + 3.5);

          const rumbleSrc = track(ctx.createBufferSource());
          rumbleSrc.buffer = noiseBuf;
          rumbleSrc.loop = true;
          const rumbleFilt = track(ctx.createBiquadFilter());
          rumbleFilt.type = "lowpass";
          rumbleFilt.frequency.setValueAtTime(540, t);
          rumbleFilt.frequency.exponentialRampToValueAtTime(85, t + 6.5);
          const rumbleGain = track(ctx.createGain());
          rumbleGain.gain.setValueAtTime(0.86, t);
          rumbleGain.gain.exponentialRampToValueAtTime(0.001, t + 8.8);
          rumbleSrc.connect(rumbleFilt).connect(rumbleGain).connect(bus);
          rumbleSrc.start(t);
          rumbleSrc.stop(t + 9.0);

          api.audio?.burst?.({
            freq: 1450,
            dur: 0.42,
            gain: 0.65,
            type: "bandpass",
          });
          api.audio?.burst?.({
            freq: 260,
            dur: 1.6,
            gain: 0.72,
            type: "lowpass",
          });
        } catch {
          /* ignore */
        }
      },
      playShockwaveHit() {
        try {
          const t = ctx.currentTime;
          const thump = track(ctx.createOscillator());
          thump.type = "triangle";
          thump.frequency.setValueAtTime(130, t);
          thump.frequency.exponentialRampToValueAtTime(28, t + 0.85);
          const thumpGain = track(ctx.createGain());
          thumpGain.gain.setValueAtTime(0.66, t);
          thumpGain.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
          thump.connect(thumpGain).connect(bus);
          thump.start(t);
          thump.stop(t + 0.95);

          api.audio?.burst?.({
            freq: 880,
            dur: 0.5,
            gain: 0.6,
            type: "bandpass",
          });
          api.audio?.burst?.({
            freq: 160,
            dur: 1.4,
            gain: 0.65,
            type: "lowpass",
          });
        } catch {
          /* ignore */
        }
      },
      stop() {
        for (const n of nodes) {
          try {
            if (typeof n.stop === "function") n.stop();
          } catch {
            /* already stopped */
          }

          try {
            if (typeof n.disconnect === "function") n.disconnect();
          } catch {
            /* ignore */
          }
        }

        nodes.length = 0;
      },
    };
  }

  // Trigger nuclear strike
  function dropNuke() {
    const world = api.world;
    if (!world) return;
    if (state) {
      // Player-facing UI string stays Russian to match Skystreet's Russian UI.
      api.ui.showBanner(
        "Бомбардировщик уже в небе",
        "Дождись завершения удара",
        2,
      );
      return;
    }

    // Scale: compact crater + wide neighborhood demolition + huge ash field
    const bounds = world.bounds;
    const mapSize = bounds
      ? Math.min(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ)
      : 3000;
    let craterR, blastR, epicenterR, ashR;
    if (mapSize >= 2400) {
      craterR = 135;
      blastR = 460;
      epicenterR = 260;
      ashR = 780;
    } else if (mapSize >= 1000) {
      craterR = 110;
      blastR = Math.round(mapSize * 0.34);
      epicenterR = 235;
      ashR = Math.round(blastR * 1.65);
    } else {
      craterR = Math.max(55, Math.round(mapSize * 0.13));
      blastR = Math.max(160, Math.round(mapSize * 0.36));
      epicenterR = Math.max(145, Math.round(blastR * 0.65));
      ashR = Math.round(blastR * 1.6);
    }

    const treeR = Math.round(blastR * 1.25);

    const look = api.player.lookDirection(new THREE.Vector3()).normalize();
    let fx = look.x,
      fz = look.z;
    const fl = Math.hypot(fx, fz);
    if (fl > 1e-3) {
      fx /= fl;
      fz /= fl;
    } else {
      fx = 0;
      fz = -1;
    }

    const pos = api.player.position;
    let cx = pos.x + fx * (blastR * 0.85 + 85);
    let cz = pos.z + fz * (blastR * 0.85 + 85);

    // If the player aims at the ground or a distant block, target that spot
    const collision = world.raw?.collision;
    if (collision && typeof collision.raycast === "function") {
      tmpV1.set(pos.x, pos.y + 1.6, pos.z);
      const hit = collision.raycast(tmpV1, look, 1400);
      if (hit) {
        const hDist = Math.hypot(hit.point.x - pos.x, hit.point.z - pos.z);
        if (hDist >= Math.max(130, craterR * 1.1)) {
          cx = hit.point.x;
          cz = hit.point.z;
        }
      }
    }

    if (bounds) {
      const pad = craterR + 20;
      if (bounds.maxX - bounds.minX > pad * 2)
        cx = THREE.MathUtils.clamp(cx, bounds.minX + pad, bounds.maxX - pad);
      else cx = (bounds.minX + bounds.maxX) * 0.5;
      if (bounds.maxZ - bounds.minZ > pad * 2)
        cz = THREE.MathUtils.clamp(cz, bounds.minZ + pad, bounds.maxZ - pad);
      else cz = (bounds.minZ + bounds.maxZ) * 0.5;
    }

    // Compact shallow crater at ground zero
    const depth = Math.round(craterR * 0.16);
    const baseY = world.baseHeightAt(cx, cz);

    const geometries = [];
    const materials = [];
    const instanced = [];
    const root = new THREE.Group();
    root.name = "nuke-strike";
    world.group.add(root);

    let bx = -fz;
    let bz = fx;
    const bl = Math.hypot(bx, bz);
    if (bl > 1e-3) {
      bx /= bl;
      bz /= bl;
    } else {
      bx = 1;
      bz = 0;
    }

    const dropTime = 2.6;
    const fallDur = 2.6;
    const impactTime = dropTime + fallDur; // 5.2 s
    const totalDur = 15.0;

    const bomberAlt = baseY + Math.max(360, epicenterR * 1.55);
    const bomberSpeed = 175;
    const bombHorizDrift = 180;
    const releasePos = new THREE.Vector3(
      cx - bx * bombHorizDrift,
      bomberAlt - 3.2,
      cz - bz * bombHorizDrift,
    );
    const impactPos = new THREE.Vector3(cx, baseY, cz);

    const bomberStart = new THREE.Vector3(
      releasePos.x - bx * bomberSpeed * dropTime,
      bomberAlt,
      releasePos.z - bz * bomberSpeed * dropTime,
    );
    const bomberDir = new THREE.Vector3(bx, 0, bz);

    const bomber = buildBomber(geometries, materials);
    bomber.group.position.copy(bomberStart);
    tmpQ.setFromUnitVectors(fwdZVec, bomberDir);
    bomber.group.quaternion.copy(tmpQ);
    root.add(bomber.group);

    const bomb = buildBomb(geometries, materials);
    bomb.group.position.copy(releasePos);
    bomb.group.visible = false;
    root.add(bomb.group);

    const marker = buildTargetMarker(craterR, blastR, geometries, materials);
    marker.group.position.set(cx, baseY + 0.35, cz);
    root.add(marker.group);

    // Pre-build explosion meshes and ash materials during approach to avoid any hitch on the detonation frame
    const exp = buildExplosionObjects(
      cx,
      baseY,
      cz,
      epicenterR,
      geometries,
      materials,
      instanced,
    );
    root.add(exp.group);

    const craterAshMat = createAshCraterMaterial(cx, cz, craterR);
    const blanketMat = createAshBlanketMaterial(cx, cz, craterR, blastR, ashR);
    const lipMat = createCraterLipMaterial(cx, cz, craterR);
    // Warm up procedural ruin textures during approach so there is no hitch at detonation
    getRuinTextures();

    // Asynchronously precompile explosion shaders on GPU while the bomber is still flying (non-blocking)
    const renderer = api.raw?.renderer;
    if (
      renderer &&
      typeof renderer.compileAsync === "function" &&
      api.raw?.camera &&
      api.raw?.scene
    ) {
      try {
        const prevVis = exp.group.visible;
        exp.group.visible = true;
        Promise.resolve(
          renderer.compileAsync(exp.group, api.raw.camera, api.raw.scene),
        ).catch(() => {});
        exp.group.visible = prevVis;
      } catch {
        /* ignore */
      }
    }

    // Fullscreen (and VR-compatible) flash sphere around the camera
    let flashMesh = null;
    let flashMat = null;
    if (api.raw?.camera) {
      const flashGeo = new THREE.SphereGeometry(0.24, 16, 8);
      flashMat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        side: THREE.BackSide,
        depthTest: false,
        depthWrite: false,
        fog: false,
      });
      flashMesh = new THREE.Mesh(flashGeo, flashMat);
      flashMesh.renderOrder = 10;
      flashMesh.frustumCulled = false;
      flashMesh.visible = false;
      geometries.push(flashGeo);
      materials.push(flashMat);
      api.raw.camera.add(flashMesh);
    }

    const sound = createNukeAudio(dropTime, impactTime);
    // Player-facing UI strings stay Russian to match Skystreet's Russian UI.
    api.ui.showBanner(
      "БОМБАРДИРОВЩИК НА КУРСЕ!",
      "Приближается самолёт с ядерным зарядом",
      2.4,
    );

    state = {
      t: 0,
      dropTime,
      fallDur,
      impactTime,
      totalDur,
      released: false,
      detonated: false,
      craterDone: false,
      buildingsDone: false,
      aftermathDone: false,
      ruinsDone: false,
      bannerDone: false,
      playerHit: false,
      pushedVehicles: new Set(),
      cx,
      cz,
      craterR,
      blastR,
      treeR,
      epicenterR,
      ashR,
      depth,
      baseY,
      bx,
      bz,
      bomberAlt,
      bomberSpeed,
      bomberStart,
      bomberDir,
      releasePos,
      impactPos,
      root,
      bomber,
      bomb,
      marker,
      exp,
      craterMesh: null,
      craterAshMat,
      blanketMat,
      lipMat,
      scorch: null,
      removedSpecs: null,
      flashMesh,
      flashMat,
      removedBuildings: 0,
      removedTrees: 0,
      geometries,
      materials,
      instanced,
      sound,
      audioStop: sound ? () => sound.stop() : null,
    };
  }

  api.addAction({
    id: "drop-nuke",
    // Action label stays Russian to match Skystreet's Russian UI.
    label: "Ядерный удар",
    icon: "warning",
    key: "KeyN",
    run: dropNuke,
  });

  api.onUpdate((dt) => {
    // 1. Update cooling ash craters and smoldering smoke plumes
    for (const sc of scorches) {
      if (sc.craterAshMat.uniforms.uHeat.value > 0.08) {
        sc.craterAshMat.uniforms.uHeat.value = Math.max(
          0.08,
          sc.craterAshMat.uniforms.uHeat.value - dt * 0.032,
        );
        sc.blanketMat.uniforms.uHeat.value = Math.max(
          0.0,
          sc.blanketMat.uniforms.uHeat.value - dt * 0.055,
        );
        if (sc.lipMat)
          sc.lipMat.uniforms.uHeat.value = Math.max(
            0.0,
            sc.lipMat.uniforms.uHeat.value - dt * 0.055,
          );
        if (sc.rubbleMat)
          sc.rubbleMat.emissiveIntensity = Math.max(
            0.03,
            sc.rubbleMat.emissiveIntensity - dt * 0.025,
          );
      }

      sc.craterAshMat.uniforms.uTime.value += dt;
      const st = sc.craterAshMat.uniforms.uTime.value;

      for (const p of sc.smokePuffs) {
        const u = (st * 0.075 + p.phase) % 1;
        p.mesh.position.set(
          p.x0 + u * 28 + Math.sin(st * 0.6 + p.phase * 6.28) * 6,
          p.y0 + 3 + u * p.maxH,
          p.z0 + u * 12,
        );
        const env = Math.sin(u * Math.PI);
        const grow = (0.45 + u * 1.85) * Math.pow(Math.max(0.001, env), 0.35);
        p.mesh.scale.set(
          p.rad0 * grow,
          p.rad0 * grow * (0.72 + env * 0.45),
          p.rad0 * grow,
        );
        p.mesh.rotation.y = st * 0.14 + p.phase * 6.28;
      }
    }

    // 2. Persistent gray haze and falling ash around the player
    if (fallout) {
      fallout.time += dt;
      const ft = fallout.time;
      const pp = api.player.position;
      const halfXZ = fallout.boxXZ * 0.5;
      const halfY = fallout.boxY * 0.5;

      fallout.mat.opacity = 0.68 * fallout.haze;
      fallout.mesh.visible = fallout.haze > 0.01;

      if (fallout.mesh.visible) {
        for (let i = 0; i < fallout.flakes.length; i++) {
          const fl = fallout.flakes[i];
          fl.x += (fl.vx + Math.sin(ft * 0.9 + fl.phase) * 1.4) * dt;
          fl.y += fl.vy * dt;
          fl.z += (fl.vz + Math.cos(ft * 0.75 + fl.phase) * 1.4) * dt;

          // Seamlessly wrap ash flakes inside a box centered on the player
          let dx = fl.x - pp.x;
          if (dx > halfXZ)
            fl.x -= fallout.boxXZ * Math.ceil((dx - halfXZ) / fallout.boxXZ);
          else if (dx < -halfXZ)
            fl.x += fallout.boxXZ * Math.ceil((-halfXZ - dx) / fallout.boxXZ);

          let dz = fl.z - pp.z;
          if (dz > halfXZ)
            fl.z -= fallout.boxXZ * Math.ceil((dz - halfXZ) / fallout.boxXZ);
          else if (dz < -halfXZ)
            fl.z += fallout.boxXZ * Math.ceil((-halfXZ - dz) / fallout.boxXZ);

          let dy = fl.y - pp.y;
          if (dy < -halfY)
            fl.y += fallout.boxY * Math.ceil((-halfY - dy) / fallout.boxY);
          else if (dy > halfY)
            fl.y -= fallout.boxY * Math.ceil((dy - halfY) / fallout.boxY);

          tmpV2.set(fl.x, fl.y, fl.z);
          tmpEuler.set(ft * fl.spin + fl.phase, ft * 0.8 + fl.phase, fl.phase);
          tmpQ.setFromEuler(tmpEuler);
          tmpS.setScalar(fl.sc);
          tmpM.compose(tmpV2, tmpQ, tmpS);
          fallout.mesh.setMatrixAt(i, tmpM);
        }

        fallout.mesh.instanceMatrix.needsUpdate = true;
      }
    }

    if (!state) return;
    const s = state;
    const world = api.world;
    if (!world) {
      disposeState();
      return;
    }

    s.t += dt;
    const t = s.t;

    // Strategic bomber flight (0 .. 10.5 s)
    if (t < 10.5) {
      const afterDrop = Math.max(0, t - s.dropTime);
      const climb = afterDrop > 0.4 ? Math.pow(afterDrop - 0.4, 1.55) * 14 : 0;
      const lateralBank =
        afterDrop > 0.4 ? Math.pow(afterDrop - 0.4, 1.65) * 9 : 0;
      const sideX = -s.bz;
      const sideZ = s.bx;

      const px =
        s.bomberStart.x + s.bx * s.bomberSpeed * t + sideX * lateralBank;
      const py = s.bomberAlt + climb;
      const pz =
        s.bomberStart.z + s.bz * s.bomberSpeed * t + sideZ * lateralBank;

      s.bomber.group.position.set(px, py, pz);
      tmpQ.setFromUnitVectors(fwdZVec, s.bomberDir);
      s.bomber.group.quaternion.copy(tmpQ);
      if (afterDrop > 0.4) {
        const turnK = Math.min(1, (afterDrop - 0.4) / 2.2);
        s.bomber.group.rotateZ(-turnK * 0.36);
        s.bomber.group.rotateX(-turnK * 0.14);
      }

      const bayOpen =
        t > s.dropTime - 0.7 && t < s.dropTime + 0.9
          ? Math.sin(
              THREE.MathUtils.clamp((t - (s.dropTime - 0.7)) / 1.6, 0, 1) *
                Math.PI,
            )
          : 0;
      s.bomber.bayLeft.rotation.z = -bayOpen * 1.45;
      s.bomber.bayRight.rotation.z = bayOpen * 1.45;

      const bomberFade =
        t > 8.0 ? THREE.MathUtils.clamp((10.5 - t) / 2.5, 0, 1) : 1;
      s.bomber.trailMat.opacity = 0.34 * bomberFade;
      s.bomber.exhaustMat.opacity =
        (0.65 + 0.18 * Math.sin(t * 35)) * bomberFade;
      s.bomber.group.visible = bomberFade > 0.02;
    } else {
      s.bomber.group.visible = false;
    }

    // Target marker pulse before detonation
    if (t < s.impactTime) {
      const pAll = t / s.impactTime;
      const pulse = 0.5 + 0.5 * Math.sin(t * (6 + pAll * 16));
      s.marker.outerMat.opacity = 0.25 + 0.35 * pulse;
      s.marker.innerMat.opacity = 0.48 + 0.44 * pulse;
      s.marker.beaconMat.opacity = 0.12 + 0.2 * pulse;
      s.marker.inner.scale.setScalar(1.0 - pAll * 0.5 + pulse * 0.06);
    }

    if (t < s.dropTime) return;

    // Bomb release moment + start whistle audio
    if (!s.released) {
      s.released = true;
      s.bomb.group.visible = true;
      s.sound?.playWhistle(s.fallDur);
    }

    // Parabolic bomb fall with whistle (2.6 .. 5.2 s)
    if (t < s.impactTime) {
      const u = (t - s.dropTime) / s.fallDur;
      const x = THREE.MathUtils.lerp(s.releasePos.x, s.impactPos.x, u);
      const z = THREE.MathUtils.lerp(s.releasePos.z, s.impactPos.z, u);
      const y = THREE.MathUtils.lerp(s.releasePos.y, s.impactPos.y, u * u);

      const u2 = Math.min(1, u + 0.015);
      const x2 = THREE.MathUtils.lerp(s.releasePos.x, s.impactPos.x, u2);
      const z2 = THREE.MathUtils.lerp(s.releasePos.z, s.impactPos.z, u2);
      const y2 = THREE.MathUtils.lerp(s.releasePos.y, s.impactPos.y, u2 * u2);

      s.bomb.group.position.set(x, y, z);
      tmpV1.set(x2 - x, y2 - y, z2 - z).normalize();
      tmpQ.setFromUnitVectors(downVec, tmpV1);
      s.bomb.group.quaternion.copy(tmpQ);
      s.bomb.group.rotateY((t - s.dropTime) * 3.8);
      s.bomb.wakeMat.opacity =
        (0.22 + 0.42 * u) * (0.8 + 0.2 * Math.sin(t * 34));
      return;
    }

    const bt = t - s.impactTime; // 0 .. 9.8 s after detonation
    const dur = s.totalDur - s.impactTime;
    const e = s.exp;
    const R = s.epicenterR;

    // Spread heavy world edits across 5 frames behind the blinding white flash — no frame drop
    if (!s.detonated) {
      s.detonated = true;
      s.bomb.group.visible = false;
      s.marker.group.visible = false;
      e.group.visible = true;
      ensureFallout(world);
      s.sound?.playDetonation();
    } else if (!s.craterDone) {
      s.craterDone = true;
      const crater = world.carveCrater({
        x: s.cx,
        z: s.cz,
        radius: s.craterR,
        depth: s.depth,
        wallPower: 2.2,
      });
      s.craterMesh = crater?.mesh || null;
      syncAllScorchCraters(world, s.blanketMat);
    } else if (!s.buildingsDone) {
      s.buildingsDone = true;
      const removedT = world.removeTreesInRadius(s.cx, s.cz, s.treeR);
      s.removedTrees = removedT.count;
      world.raw?.grass?.excludeCircle?.(s.cx, s.cz, s.blastR);
      const removedB = world.removeBuildingsInRadius(s.cx, s.cz, s.blastR, {
        buildMesh: false,
      });
      if (removedB.mesh) {
        removedB.mesh.traverse((o) => {
          if (o.geometry) o.geometry.dispose();
        });
      }

      s.removedBuildings = removedB.count;
      s.removedSpecs = removedB.specs || [];
    } else if (!s.aftermathDone) {
      s.aftermathDone = true;
      s.scorch = createAshAftermath(
        world,
        s.cx,
        s.cz,
        s.craterR,
        s.blastR,
        s.ashR,
        s.craterMesh,
        s.craterAshMat,
        s.blanketMat,
        s.lipMat,
      );
    } else if (!s.ruinsDone) {
      s.ruinsDone = true;
      populateRuinsAndDebris(
        world,
        s.scorch,
        s.removedSpecs,
        s.cx,
        s.cz,
        s.craterR,
        s.blastR,
      );
      s.removedSpecs = null;
    }

    // Double blinding flash (0 .. 2.0 s)
    if (s.flashMesh && s.flashMat) {
      if (bt < 2.0) {
        const dist = Math.hypot(
          api.player.position.x - s.cx,
          api.player.position.z - s.cz,
        );
        const distK = THREE.MathUtils.clamp(1.15 - dist / 2800, 0.5, 1.0);
        let flash = 0;
        if (bt < 0.16) flash = THREE.MathUtils.lerp(0.96, 0.72, bt / 0.16);
        else if (bt < 0.38)
          flash = THREE.MathUtils.lerp(0.72, 0.98, (bt - 0.16) / 0.22);
        else flash = 0.98 * Math.pow(Math.max(0, 1 - (bt - 0.38) / 1.62), 2.2);
        s.flashMat.opacity = flash * distK;
        s.flashMat.color
          .copy(flashWhite)
          .lerp(flashWarm, THREE.MathUtils.clamp((bt - 0.2) / 1.2, 0, 1));
        s.flashMesh.visible = s.flashMat.opacity > 0.005;
      } else {
        s.flashMesh.visible = false;
      }
    }

    // Smooth atmosphere transition: orange blast glow -> gray nuclear haze + falling ash
    if (fallout) {
      fallout.blastGlow =
        bt < 0.35 ? bt / 0.35 : Math.max(0, 1 - (bt - 0.35) / 5.2);
      const targetHaze = THREE.MathUtils.clamp((bt - 1.2) / 4.2, 0, 1);
      fallout.haze = Math.max(fallout.haze, targetHaze);
      applyAtmosphere();
    }

    // Smooth mushroom cloud fade-out over the final 2.6 s (t = 12.4 .. 15.0 s)
    const fadeOut =
      bt > dur - 2.6 ? THREE.MathUtils.clamp((dur - bt) / 2.6, 0, 1) : 1.0;

    // 1. Inner white flash core (0 .. 2.3 s)
    if (bt < 2.3) {
      const k = bt / 2.3;
      const cr = R * (0.3 + 0.95 * Math.pow(k, 0.42));
      e.core.scale.setScalar(cr);
      e.core.position.y = cr * 0.45 + bt * 26;
      e.coreMat.opacity = Math.pow(1 - k, 1.8);
      e.core.visible = true;
    } else {
      e.core.visible = false;
    }

    // 2. Expanding and rising fireball (0 .. 6.2 s)
    if (bt < 6.2) {
      const fk = bt / 6.2;
      const fRad =
        R *
        (0.35 + 0.88 * Math.pow(Math.min(bt / 1.9, 1), 0.48)) *
        (1 + fk * 0.28);
      e.fireball.scale.set(fRad, fRad * (0.92 + fk * 0.15), fRad);
      e.fireball.position.y = fRad * 0.42 + bt * bt * 4.8 + bt * 36;
      e.fireballMat.uniforms.uTime.value = bt;
      e.fireballMat.uniforms.uHeat.value = Math.max(
        0.05,
        1.35 * Math.pow(1 - fk, 1.3),
      );
      e.fireballMat.uniforms.uEmber.value = Math.max(0.1, 1.0 - fk * 0.85);
      e.fireballMat.uniforms.uOpacity.value = Math.min(
        1,
        (1 - Math.max(0, (fk - 0.55) / 0.45)) * fadeOut,
      );
      e.fireball.visible = e.fireballMat.uniforms.uOpacity.value > 0.02;
    } else {
      e.fireball.visible = false;
    }

    // 3. Supersonic shockwave and physical impulse
    const shockSpeed = 380;
    const shockR = 30 + bt * shockSpeed;
    const maxShockR = Math.max(R * 6.0, s.blastR * 3.4);
    if (shockR < maxShockR) {
      const sk = shockR / maxShockR;
      e.shockDome.scale.set(shockR, shockR * 0.72, shockR);
      e.shockMat.uniforms.uOpacity.value = 0.8 * Math.pow(1 - sk, 1.45);
      e.shockDome.visible = true;

      e.dustRing.scale.set(shockR * 0.96, 22 + sk * 55, shockR * 0.96);
      e.dustRingMat.uniforms.uTime.value = bt;
      e.dustRingMat.uniforms.uHeat.value = Math.max(0, 0.55 * (1 - sk * 1.6));
      e.dustRingMat.uniforms.uOpacity.value = 0.74 * Math.pow(1 - sk, 1.15);
      e.dustRing.visible = true;
    } else {
      e.shockDome.visible = false;
      e.dustRing.visible = false;
    }

    if (!s.playerHit && shockR < maxShockR) {
      const pp = api.player.position;
      const dx = pp.x - s.cx;
      const dz = pp.z - s.cz;
      const dist = Math.hypot(dx, dz);
      if (dist <= shockR) {
        s.playerHit = true;
        const falloff = THREE.MathUtils.clamp(
          1 - dist / (maxShockR * 1.05),
          0.15,
          1.0,
        );
        const dirX = dist > 1 ? dx / dist : 0;
        const dirZ = dist > 1 ? dz / dist : 1;
        api.player.applyImpulse(
          new THREE.Vector3(
            dirX * (20 + 40 * falloff),
            11 + 22 * falloff,
            dirZ * (20 + 40 * falloff),
          ),
        );
        if (dist > 70) s.sound?.playShockwaveHit();
      }
    }

    const vehicles = api.raw?.vehicles?.list;
    if (vehicles && vehicles.length && shockR < maxShockR) {
      for (const v of vehicles) {
        if (s.pushedVehicles.has(v) || !v.phys?.pos || !v.phys?.vel) continue;
        const dx = v.phys.pos.x - s.cx;
        const dz = v.phys.pos.z - s.cz;
        const dist = Math.hypot(dx, dz);
        if (dist <= shockR) {
          s.pushedVehicles.add(v);
          const falloff = THREE.MathUtils.clamp(
            1 - dist / maxShockR,
            0.15,
            1.0,
          );
          const dirX = dist > 1 ? dx / dist : 0;
          const dirZ = dist > 1 ? dz / dist : 1;
          v.phys.vel.x += dirX * 34 * falloff;
          v.phys.vel.y += 15 * falloff;
          v.phys.vel.z += dirZ * 34 * falloff;
        }
      }
    }

    // 4. Rising giant mushroom cloud (~1 km tall)
    const riseK = THREE.MathUtils.clamp(bt / 6.8, 0, 1);
    const riseEase = 1 - Math.pow(1 - riseK, 2.2);
    const capH = R * (0.48 + 3.75 * riseEase);
    const capRad = R * (0.62 + 1.65 * Math.pow(riseEase, 0.72));
    const stemRad = R * (0.26 + 0.18 * riseEase);

    e.stem.scale.set(stemRad, Math.max(10, capH * 0.94), stemRad);
    e.stemMat.uniforms.uTime.value = bt;
    e.stemMat.uniforms.uHeat.value = Math.max(
      0.04,
      0.88 * Math.pow(1 - riseK, 1.7),
    );
    e.stemMat.uniforms.uEmber.value = Math.max(0.08, 0.82 * (1 - riseK * 0.75));
    e.stemMat.uniforms.uOpacity.value = 0.95 * fadeOut;
    e.stemMat.depthWrite = fadeOut > 0.92;

    const skirtR = R * (0.92 + 0.95 * riseEase);
    e.skirt.scale.set(skirtR, R * (0.2 + 0.16 * riseEase), skirtR);
    e.skirtMat.uniforms.uTime.value = bt;
    e.skirtMat.uniforms.uHeat.value = Math.max(0.0, 0.35 * (1 - riseK * 1.5));
    e.skirtMat.uniforms.uOpacity.value = 0.86 * fadeOut;
    e.skirtMat.depthWrite = fadeOut > 0.92;

    e.capGroup.position.y = capH;
    e.capGroup.scale.set(capRad, capRad * (0.58 + 0.12 * riseEase), capRad);
    e.capGroup.rotation.y = bt * 0.09;
    e.capMat.uniforms.uTime.value = bt;
    e.capMat.uniforms.uHeat.value = Math.max(
      0.02,
      1.15 * Math.pow(1 - riseK, 1.6),
    );
    e.capMat.uniforms.uEmber.value = Math.max(0.12, 0.95 * (1 - riseK * 0.6));
    e.capMat.uniforms.uOpacity.value = 0.97 * fadeOut;
    e.capMat.depthWrite = fadeOut > 0.92;

    if (bt > 0.35 && bt < 4.2) {
      const wk = (bt - 0.35) / 3.85;
      const wOp = Math.sin(wk * Math.PI) * 0.64;
      const wRad = R * (0.95 + wk * 1.5);
      e.wilson.position.y = capH * 0.62;
      e.wilson.scale.set(wRad, R * (0.12 + wk * 0.08), wRad);
      e.wilsonMat.opacity = wOp * fadeOut;
      e.wilson.visible = true;
    } else {
      e.wilson.visible = false;
    }

    // 5. Flying burning debris
    const coolK = THREE.MathUtils.clamp(bt / 5.8, 0, 1);
    e.debrisMat.emissiveIntensity = Math.max(0, 1.6 * (1 - coolK));
    for (let i = 0; i < e.debris.length; i++) {
      const d = e.debris[i];
      if (!d.landed) {
        d.vy -= 26 * dt;
        d.x += d.vx * dt;
        d.y += d.vy * dt;
        d.z += d.vz * dt;
        d.rx += d.wx * dt;
        d.ry += d.wy * dt;
        d.rz += d.wz * dt;

        const groundRel = world.heightAt(s.cx + d.x, s.cz + d.z) - s.baseY;
        if (d.y <= groundRel + 0.8 && d.vy < 0) {
          d.y = groundRel + 0.8;
          d.landed = true;
        }
      }

      tmpV2.set(d.x, d.y, d.z);
      tmpEuler.set(d.rx, d.ry, d.rz);
      tmpQ.setFromEuler(tmpEuler);
      tmpS.set(d.sx * fadeOut, d.sy * fadeOut, d.sz * fadeOut);
      tmpM.compose(tmpV2, tmpQ, tmpS);
      e.debrisMesh.setMatrixAt(i, tmpM);
    }

    e.debrisMesh.instanceMatrix.needsUpdate = true;

    // 6. Vortex of sparks and ash around the stem
    e.ashMat.color
      .copy(ashHot)
      .lerp(ashCool, THREE.MathUtils.clamp(bt / 6.5, 0, 1));
    e.ashMat.opacity = 0.74 * fadeOut;
    for (let i = 0; i < e.ash.length; i++) {
      const a = e.ash[i];
      a.x += (a.vx + Math.sin(bt * 1.8 + a.phase) * 7) * dt;
      a.y += a.vy * Math.max(-0.35, 1 - bt * 0.14) * dt;
      a.z += (a.vz + Math.cos(bt * 1.5 + a.phase) * 7) * dt;
      tmpV2.set(a.x, Math.max(1, a.y), a.z);
      tmpEuler.set(bt * 1.4 + a.phase, bt * 0.9, a.phase);
      tmpQ.setFromEuler(tmpEuler);
      tmpS.setScalar(a.sc);
      tmpM.compose(tmpV2, tmpQ, tmpS);
      e.ashMesh.setMatrixAt(i, tmpM);
    }

    e.ashMesh.instanceMatrix.needsUpdate = true;

    // 7. Final banner (after building demolition and shockwave passage)
    if (bt >= 2.4 && s.buildingsDone && !s.bannerDone) {
      s.bannerDone = true;
      // Player-facing summary banner stays Russian to match Skystreet's Russian UI.
      const parts = [
        `Зона сноса Ø ${Math.round(s.blastR * 2)} м`,
        `Зданий: ${s.removedBuildings}`,
      ];
      if (s.removedTrees > 0) parts.push(`Деревьев: ${s.removedTrees}`);
      api.ui.showBanner("ЭПИЦЕНТР УНИЧТОЖЕН", parts.join(" · "), 5);
    }

    if (t >= s.totalDur) disposeState();
  });

  api.onWorldUnload(() => {
    disposeState();
    clearScorches();
    clearFallout();
  });

  api.onDispose(() => {
    disposeState();
    clearScorches();
    clearFallout();
    disposeRuinTextures();
  });
}
