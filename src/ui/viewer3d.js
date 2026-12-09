// 3D model viewer (three.js, loaded on demand). CAD convention: Z up.
export async function create3DViewer(container, meshes) {
  const THREE = await import('three');
  const { OrbitControls } = await import('three/examples/jsm/controls/OrbitControls.js');
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  renderer.setClearColor(0xf3f6fb, 1);
  container.innerHTML = '';
  container.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 1e7);
  camera.up.set(0, 0, 1);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a96a8, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  scene.add(sun);
  const sun2 = new THREE.DirectionalLight(0xffffff, 0.45);
  scene.add(sun2);

  const group = new THREE.Group();
  const box = new THREE.Box3();
  for (const m of meshes || []) {
    if (m.positions && m.positions.length && m.indices && m.indices.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(m.positions, 3));
      if (m.normals && m.normals.length === m.positions.length) g.setAttribute('normal', new THREE.BufferAttribute(m.normals, 3));
      else g.computeVertexNormals();
      g.setIndex(new THREE.BufferAttribute(m.indices, 1));
      const c = m.color || [180, 190, 205];
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(c[0] / 255, c[1] / 255, c[2] / 255), metalness: 0.05, roughness: 0.75,
        side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      });
      const mesh = new THREE.Mesh(g, mat);
      group.add(mesh);
      g.computeBoundingBox(); box.union(g.boundingBox);
    }
    if (m.edges && m.edges.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(m.edges, 3));
      const lines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x1b2430 }));
      group.add(lines);
      g.computeBoundingBox(); box.union(g.boundingBox);
    }
  }
  scene.add(group);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.screenSpacePanning = true;

  function fit() {
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(1e-6, box.getSize(new THREE.Vector3()).length() / 2);
    const dist = r / Math.sin((camera.fov * Math.PI / 180) / 2) * 1.08;
    // the drawing's saved 3D view direction, otherwise a south east isometric view
    const vd = (meshes && meshes.viewDir) || [1, -1, 1];
    const dir = new THREE.Vector3(vd[0], vd[1], vd[2]).normalize();
    if (Math.hypot(dir.x, dir.y) < 1e-4) dir.set(1e-3, -1e-3, dir.z < 0 ? -1 : 1).normalize();
    camera.position.copy(c).addScaledVector(dir, dist);
    camera.near = Math.max(dist / 1000, 1e-4);
    camera.far = dist * 100;
    camera.updateProjectionMatrix();
    controls.target.copy(c);
    controls.update();
    sun.position.copy(c).add(new THREE.Vector3(r * 2, -r * 3, r * 4));
    sun2.position.copy(c).add(new THREE.Vector3(-r * 3, r * 2, r));
  }
  function resize() {
    const w = container.clientWidth || 1, h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  // Draw only when something changed (turning, zooming, resizing), not 60 times a second; nothing is drawn while
  // the 3D view is hidden. controls.update() keeps asking for frames while the turn slows down (damping).
  let alive = true, frame = 0;
  function requestRender() { if (alive && !frame) frame = requestAnimationFrame(draw); }
  function draw() {
    frame = 0;
    if (!alive || !container.clientWidth || !container.clientHeight) return; // hidden
    controls.update();
    renderer.render(scene, camera);
  }
  controls.addEventListener('change', requestRender);
  const ro = new ResizeObserver(() => { resize(); requestRender(); });
  ro.observe(container);
  resize(); fit(); requestRender();
  return {
    fit() { fit(); requestRender(); },
    empty: box.isEmpty(),
    snapshot: () => { renderer.render(scene, camera); return renderer.domElement.toDataURL('image/png'); },
    dispose() {
      alive = false; if (frame) cancelAnimationFrame(frame);
      ro.disconnect(); controls.removeEventListener('change', requestRender); controls.dispose();
      group.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
      renderer.dispose(); renderer.forceContextLoss(); // give the WebGL context back now: browsers allow only about 16 at once
      container.innerHTML = '';
    },
  };
}
