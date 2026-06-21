import React, { useRef, useEffect, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";

/* =========================================================================
   Anatomical body viewer — REAL human meshes with SKIN + CLOTHING.
       Male / Female      and      Skin / Wireframe   toggles
   Both GLBs carry their own textured/colored materials (male: procedural skin
   + grey briefs; female: photographic skin + red bra/underwear). The viewer
   just loads them, shows one at a time, and can switch to a wireframe view.
   Left-drag rotates; momentum + idle spin + reset included.

   SETUP
   -----
   1. Put BOTH files in /public:  anatomy_male.glb , anatomy_female.glb
   2. npm install three
   3. Render <AnatomyWireframeGLB /> (client component).
   ========================================================================= */

const URLS = { male: "/anatomy_male.glb", female: "/anatomy_female.glb" };
const SKIN_BG = new THREE.Color(0xdfe3e8);
const WIRE_BG = new THREE.Color(0x060c18);

export default function AnatomyWireframeGLB() {
  const mountRef = useRef(null);
  const refs = useRef({});
  const stateRef = useRef({ isDragging: false, prevX: 0, prevY: 0, velX: 0, velY: 0, rotX: 0, rotY: 0 });
  const [sex, setSex] = useState("male");
  const [mode, setMode] = useState("skin");        // skin | wire
  const [status, setStatus] = useState("loading"); // loading | ready | error
  const [autoRotate, setAutoRotate] = useState(true);
  const [stomach, setStomach] = useState(0);        // 0..1 belly size slider

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    const width = mount.clientWidth, height = mount.clientHeight;

    const scene = new THREE.Scene();
    scene.background = SKIN_BG.clone();
    const camera = new THREE.PerspectiveCamera(36, width / height, 0.1, 100);
    camera.position.set(0, 0, 8.6);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    mount.appendChild(renderer.domElement);

    const hemi = new THREE.HemisphereLight(0xffffff, 0x9aa0a8, 0.95);
    const key = new THREE.DirectionalLight(0xffffff, 1.05); key.position.set(3, 4, 5);
    const fill = new THREE.DirectionalLight(0xffffff, 0.45); fill.position.set(-4, 1, 2);
    const rim = new THREE.DirectionalLight(0xbfe9ff, 0.4); rim.position.set(0, 2, -5);
    const amb = new THREE.AmbientLight(0xffffff, 0.3);
    scene.add(hemi, key, fill, rim, amb);

    const body = new THREE.Group();
    scene.add(body);

    const wireMat = new THREE.MeshBasicMaterial({ color: 0x1fd9ff, wireframe: true, transparent: true, opacity: 0.6 });
    const origMat = new Map(); // mesh.uuid -> original material
    const groups = {};         // sex -> THREE.Group
    const morphMeshes = [];     // meshes carrying stomach-morph data

    refs.current = { scene, camera, renderer, body, wireMat, origMat, groups, morphMeshes };

    // Normalize each loaded model to a consistent on-screen size & position,
    // since the two source GLBs come at different scales / origins.
    const fitGroup = (g) => {
      const box = new THREE.Box3().setFromObject(g);
      const size = new THREE.Vector3(); box.getSize(size);
      const center = new THREE.Vector3(); box.getCenter(center);
      const targetHeight = 6.0;
      const s = targetHeight / (size.y || 1);
      g.scale.setScalar(s);
      // recompute after scaling to recenter
      const box2 = new THREE.Box3().setFromObject(g);
      const c2 = new THREE.Vector3(); box2.getCenter(c2);
      g.position.sub(c2);
    };

    // --- STOMACH / WAIST MORPH ---------------------------------------------
    // Belly size is a smooth radial expansion of the waist band, applied in
    // each model's LOCAL coords using the BODY's local bbox as the reference
    // frame (so clothing morphs together with the body). Captured at load,
    // driven live by the slider. Because neighbouring verts move alike, the
    // mesh deforms smoothly with no tearing.
    const WAIST = 0.475;   // belly centre, as fraction of body height
    const WIDTH = 0.13;    // bell half-width of the morph band
    const PUSH  = 0.18;    // outward displacement at slider = 100% (local units)
    // Upper cutoff: the morph fades to zero between these height fractions, so
    // anything above the navel (notably the female's bra, which shares one mesh
    // with the underwear) stays completely fixed and never distorts.
    const CUT_HI = 0.64;   // fully zero at/above this fraction
    const CUT_LO = 0.58;   // start fading here

    // Find the body mesh in a group (largest vertex count) to use as reference.
    const findBody = (g) => {
      let best = null, bestN = -1;
      g.traverse((o) => {
        if (o.isMesh) {
          const n = o.geometry.getAttribute("position").count;
          if (n > bestN) { bestN = n; best = o; }
        }
      });
      return best;
    };

    const captureMorph = (g) => {
      const ref = findBody(g);
      if (!ref) return;
      ref.geometry.computeBoundingBox();
      const bb = ref.geometry.boundingBox;
      // The two source models use different up-axes (male is Y-up, the female
      // GLB is authored Z-up). Detect the height axis as the LONGEST bbox
      // dimension, and treat the other two as the radial (girth) plane.
      const ext = [bb.max.x - bb.min.x, bb.max.y - bb.min.y, bb.max.z - bb.min.z];
      const hAxis = ext.indexOf(Math.max(ext[0], ext[1], ext[2])); // 0=x,1=y,2=z
      const rAxes = [0, 1, 2].filter((a) => a !== hAxis);           // radial plane
      const mn = [bb.min.x, bb.min.y, bb.min.z];
      const mx = [bb.max.x, bb.max.y, bb.max.z];
      const hlo = mn[hAxis], H = (mx[hAxis] - mn[hAxis]) || 1;
      const c0 = (mn[rAxes[0]] + mx[rAxes[0]]) / 2;
      const c1 = (mn[rAxes[1]] + mx[rAxes[1]]) / 2;
      // PUSH is expressed as a fraction of body height so it feels the same on
      // models of different scales.
      const push = PUSH * (H / 6.0);

      g.traverse((o) => {
        if (!o.isMesh) return;
        const posAttr = o.geometry.getAttribute("position");
        const N = posAttr.count;
        const base = new Float32Array(posAttr.array);
        const wgt = new Float32Array(N);
        const dir = new Float32Array(N * 2); // outward dir in the 2 radial axes
        for (let i = 0; i < N; i++) {
          const p = [base[i * 3], base[i * 3 + 1], base[i * 3 + 2]];
          const frac = (p[hAxis] - hlo) / H;
          const t = (frac - WAIST) / WIDTH;
          let w = Math.exp(-t * t);
          let cut = Math.min(1, Math.max(0, (CUT_HI - frac) / (CUT_HI - CUT_LO)));
          cut = cut * cut * (3 - 2 * cut);
          w *= cut;
          wgt[i] = w < 0.01 ? 0 : w;
          const d0 = p[rAxes[0]] - c0, d1 = p[rAxes[1]] - c1;
          const r = Math.hypot(d0, d1) || 1e-5;
          dir[i * 2] = d0 / r;
          dir[i * 2 + 1] = d1 / r;
        }
        o.userData.morph = { base, wgt, dir, rAxes, push };
        morphMeshes.push(o);
      });
    };

    const applyStomach = (amount) => {
      morphMeshes.forEach((o) => {
        const m = o.userData.morph;
        if (!m) return;
        const posAttr = o.geometry.getAttribute("position");
        const arr = posAttr.array;
        const { base, wgt, dir, rAxes, push } = m;
        const a0 = rAxes[0], a1 = rAxes[1];
        for (let i = 0; i < wgt.length; i++) {
          // reset to rest, then displace only in the radial plane
          arr[i * 3] = base[i * 3]; arr[i * 3 + 1] = base[i * 3 + 1]; arr[i * 3 + 2] = base[i * 3 + 2];
          const w = wgt[i];
          if (w <= 0) continue;
          const disp = amount * w * push;
          arr[i * 3 + a0] = base[i * 3 + a0] + dir[i * 2] * disp;
          arr[i * 3 + a1] = base[i * 3 + a1] + dir[i * 2 + 1] * disp;
        }
        posAttr.needsUpdate = true;
        o.geometry.computeBoundingSphere();
      });
    };
    refs.current.applyStomach = applyStomach;

    const loader = new GLTFLoader();
    const loadOne = (k) => new Promise((res) => {
      loader.load(URLS[k], (gltf) => {
        const g = gltf.scene;
        g.traverse((o) => {
          if (o.isMesh && o.material) {
            // Keep each mesh's own baked material (skin / fabric / eyes).
            // Tidy PBR so textures read cleanly under the studio lights.
            const mats = Array.isArray(o.material) ? o.material : [o.material];
            mats.forEach((m) => {
              if ("metalness" in m) m.metalness = 0.0;
              if ("roughness" in m && (m.roughness === undefined || m.roughness < 0.4)) m.roughness = 0.7;
              m.needsUpdate = true;
            });
            origMat.set(o.uuid, o.material);
          }
        });
        fitGroup(g);
        captureMorph(g);
        g.visible = (k === sex);
        groups[k] = g; body.add(g); res();
      }, undefined, (err) => { console.error("load fail", k, err); res(); });
    });

    Promise.all([loadOne("male"), loadOne("female")]).then(() => {
      if (!groups.male && !groups.female) { setStatus("error"); return; }
      applyMode(mode); applySex(sex); applyStomach(stomach); setStatus("ready");
    });

    function applySex(s) {
      Object.entries(groups).forEach(([k, g]) => { if (g) g.visible = (k === s); });
    }
    function applyMode(m) {
      scene.background = (m === "skin" ? SKIN_BG : WIRE_BG).clone();
      Object.values(groups).forEach((g) => {
        if (!g) return;
        g.traverse((o) => {
          if (o.isMesh) {
            const orig = origMat.get(o.uuid);
            o.material = (m === "skin") ? (orig || o.material) : wireMat;
          }
        });
      });
    }
    refs.current.applySex = applySex;
    refs.current.applyMode = applyMode;

    // interaction
    const st = stateRef.current, el = renderer.domElement;
    const down = (x, y) => { st.isDragging = true; st.prevX = x; st.prevY = y; setAutoRotate(false); };
    const move = (x, y) => {
      if (!st.isDragging) return;
      const dx = x - st.prevX, dy = y - st.prevY; st.prevX = x; st.prevY = y;
      st.velY = dx * 0.01; st.velX = dy * 0.01; st.rotY += st.velY; st.rotX += st.velX;
    };
    const up = () => { st.isDragging = false; };
    const md = (e) => e.button === 0 && down(e.clientX, e.clientY);
    const mm = (e) => move(e.clientX, e.clientY);
    const ts = (e) => down(e.touches[0].clientX, e.touches[0].clientY);
    const tm = (e) => move(e.touches[0].clientX, e.touches[0].clientY);
    el.addEventListener("mousedown", md); window.addEventListener("mousemove", mm); window.addEventListener("mouseup", up);
    el.addEventListener("touchstart", ts, { passive: true }); el.addEventListener("touchmove", tm, { passive: true }); el.addEventListener("touchend", up);

    let raf;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (!st.isDragging) {
        st.rotY += st.velY; st.rotX += st.velX; st.velY *= 0.94; st.velX *= 0.94;
        if (Math.abs(st.velY) < 0.0005 && Math.abs(st.velX) < 0.0005) st.rotY += 0.0035;
      }
      st.rotX = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, st.rotX));
      body.rotation.y = st.rotY; body.rotation.x = st.rotX; renderer.render(scene, camera);
    };
    tick();
    const onResize = () => { const w = mount.clientWidth, h = mount.clientHeight; camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.setSize(w, h); };
    window.addEventListener("resize", onResize);

    return () => {
      cancelAnimationFrame(raf); window.removeEventListener("resize", onResize);
      el.removeEventListener("mousedown", md); window.removeEventListener("mousemove", mm); window.removeEventListener("mouseup", up);
      el.removeEventListener("touchstart", ts); el.removeEventListener("touchmove", tm); el.removeEventListener("touchend", up);
      mount.removeChild(renderer.domElement); wireMat.dispose(); renderer.dispose();
    };
  }, []);

  useEffect(() => { const r = refs.current; if (r.applySex) r.applySex(sex); }, [sex]);
  useEffect(() => { const r = refs.current; if (r.applyMode) r.applyMode(mode); }, [mode]);
  useEffect(() => { const r = refs.current; if (r.applyStomach) r.applyStomach(stomach); }, [stomach]);

  const reset = () => { const s = stateRef.current; s.rotX = 0; s.rotY = 0; s.velX = 0; s.velY = 0; setAutoRotate(true); };

  const dark = mode === "wire";
  const accent = dark ? "#1fd9ff" : "#2b6cb0";
  const sub = dark ? "#5fb8d8" : "#5a6b7a";

  const Seg = ({ value, set, opts }) => (
    <div style={{ display: "flex", background: dark ? "rgba(31,217,255,0.07)" : "rgba(43,108,176,0.08)",
      border: `1px solid ${dark ? "rgba(31,217,255,0.35)" : "rgba(43,108,176,0.35)"}`,
      borderRadius: 6, overflow: "hidden", fontSize: 12 }}>
      {opts.map((o) => (
        <button key={o} onClick={() => set(o)} style={{
          padding: "8px 16px", border: "none", cursor: "pointer", textTransform: "uppercase",
          fontFamily: "inherit", letterSpacing: "0.1em", transition: "all 0.2s",
          background: value === o ? (dark ? "rgba(31,217,255,0.22)" : "rgba(43,108,176,0.22)") : "transparent",
          color: value === o ? accent : sub, fontWeight: value === o ? 700 : 400,
        }}>{o === "wire" ? "wireframe" : o}</button>
      ))}
    </div>
  );

  return (
    <div style={{ position: "relative", width: "100%", height: "100vh", overflow: "hidden",
      fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace",
      background: dark ? "#060c18" : "linear-gradient(180deg,#eef1f4 0%,#d7dbe0 100%)" }}>
      <div ref={mountRef} style={{ width: "100%", height: "100%", cursor: "grab" }}
        onMouseDown={(e) => (e.currentTarget.style.cursor = "grabbing")}
        onMouseUp={(e) => (e.currentTarget.style.cursor = "grab")} />

      {status !== "ready" && (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
          color: accent, fontSize: 13, letterSpacing: "0.15em", textTransform: "uppercase", pointerEvents: "none" }}>
          {status === "loading" ? "Loading anatomical meshes…" : "Could not load /anatomy_*.glb"}
        </div>
      )}

      <div style={{ position: "absolute", top: 24, left: 24, color: accent, letterSpacing: "0.12em", fontSize: 13, pointerEvents: "none" }}>
        <div style={{ fontSize: 11, opacity: 0.55, textTransform: "uppercase" }}>Anatomy Viewer</div>
        <div style={{ fontSize: 22, letterSpacing: "0.18em" }}>{sex === "male" ? "MALE" : "FEMALE"}&nbsp;BODY</div>
        <div style={{ fontSize: 10, opacity: 0.5, marginTop: 2 }}>real mesh &middot; {mode === "skin" ? "skin + clothing" : "wireframe"}</div>
      </div>

      <div style={{ position: "absolute", top: 24, right: 24, display: "flex", flexDirection: "column", gap: 10, alignItems: "flex-end" }}>
        <Seg value={sex} set={setSex} opts={["male", "female"]} />
        <Seg value={mode} set={setMode} opts={["skin", "wire"]} />

        {/* Stomach / waist size slider — morphs body + clothing together */}
        <div style={{ marginTop: 6, padding: "10px 14px", borderRadius: 6,
          background: dark ? "rgba(31,217,255,0.07)" : "rgba(43,108,176,0.08)",
          border: `1px solid ${dark ? "rgba(31,217,255,0.35)" : "rgba(43,108,176,0.35)"}`,
          display: "flex", flexDirection: "column", gap: 6, width: 168 }}>
          <div style={{ display: "flex", justifyContent: "space-between", color: sub,
            fontSize: 10, letterSpacing: "0.1em", textTransform: "uppercase" }}>
            <span>Stomach size</span>
            <span style={{ color: accent }}>{Math.round(stomach * 100)}%</span>
          </div>
          <input type="range" min={0} max={1} step={0.01} value={stomach}
            onChange={(e) => setStomach(parseFloat(e.target.value))}
            style={{ width: "100%", accentColor: accent, cursor: "pointer" }} />
        </div>
      </div>

      <div style={{ position: "absolute", bottom: 24, left: 24, color: sub, fontSize: 12, letterSpacing: "0.05em", lineHeight: 1.7, pointerEvents: "none" }}>
        <div>&#9680; Left-click + drag to rotate</div>
        <div style={{ opacity: 0.7 }}>{autoRotate ? "\u21bb idle auto-rotation on" : "\u2726 manual control"}</div>
      </div>

      <button onClick={reset} style={{
        position: "absolute", bottom: 24, right: 24,
        background: dark ? "rgba(31,217,255,0.08)" : "rgba(43,108,176,0.1)",
        border: `1px solid ${dark ? "rgba(31,217,255,0.4)" : "rgba(43,108,176,0.4)"}`,
        color: accent, padding: "9px 18px", borderRadius: 4, fontSize: 12,
        letterSpacing: "0.1em", textTransform: "uppercase", cursor: "pointer",
        fontFamily: "inherit", transition: "background 0.2s",
      }}>Reset View</button>
    </div>
  );
}
