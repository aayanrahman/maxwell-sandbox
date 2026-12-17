import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MAT_COW, MAT_PEC, makeGridSpec, type GridSpec } from './constants';
import { CpuCowFdtd } from './cpuSolver';
import { buildGenericStealthJetMesh, loadHolsteinCowMesh, type TriMesh } from './mesh';
import type { CameraState, CowHudStats, RenderOptions } from './webgpuSim';
import type { RadarTargetId } from './fallback';

const JET_GLSL_FN = /* glsl */ `
vec3 cowJetColormap(float tIn) {
  float t = clamp(tIn, 0.0, 1.0);
  float r = clamp(1.5 - abs(4.0 * t - 3.0), 0.0, 1.0);
  float g = clamp(1.5 - abs(4.0 * t - 2.0), 0.0, 1.0);
  float b = clamp(1.5 - abs(4.0 * t - 1.0), 0.0, 1.0);
  return vec3(r, g, b);
}
`;

interface FieldUniforms {
  uField3D: { value: THREE.Data3DTexture };
  uDomSize: { value: THREE.Vector3 };
  uSimCenter: { value: THREE.Vector3 };
  uSimYOffset: { value: number };
  uFieldBlend: { value: number };
  uIsJet: { value: number };
  uGroundSampleY: { value: number };
}

function selectSurfaceArrowAnchors(mesh: TriMesh, cellSizeM: number): Uint32Array {
  const seen = new Set<string>();
  const picked: number[] = [];
  const vCount = mesh.positions.length / 3;
  for (let v = 0; v < vCount; v++) {
    const x = mesh.positions[v * 3];
    const y = mesh.positions[v * 3 + 1];
    const z = mesh.positions[v * 3 + 2];
    const key = `${Math.floor(x / cellSizeM)},${Math.floor(y / cellSizeM)},${Math.floor(z / cellSizeM)}`;
    if (!seen.has(key)) {
      seen.add(key);
      picked.push(v);
    }
  }
  return new Uint32Array(picked);
}

export class ThreeCowRenderer {
  readonly spec: GridSpec;
  readonly highRes: boolean;
  fdtd: CpuCowFdtd;
  private target: RadarTargetId = 'cow';
  private yawDeg = 0;
  private fieldBlend = 0.58; // 0 = pure photoreal PBR, 0.58 = hero PBR + glowing FDTD field, 1 = full ANSYS meme

  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;

  private readonly cowVoxelMesh: TriMesh;
  private readonly jetVoxelMesh: TriMesh;
  private readonly cowArrowAnchors: Uint32Array;
  private readonly jetArrowAnchors: Uint32Array;

  private readonly targetRoot = new THREE.Group();
  private cowModelGroup: THREE.Group | null = null;
  private jetModelMesh: THREE.Mesh;
  private readonly groundMesh: THREE.Mesh;
  private readonly sliceMesh: THREE.Mesh;
  private readonly sliceMat: THREE.ShaderMaterial;
  private readonly arrowGeom: THREE.BufferGeometry;
  private readonly arrowLines: THREE.LineSegments;

  private fieldTex3D: THREE.Data3DTexture;
  private fieldBytes: Uint8Array;
  private readonly fieldUniforms: FieldUniforms;
  private cowTriangleCount = 0;

  private constructor(
    canvas: HTMLCanvasElement,
    renderer: THREE.WebGLRenderer,
    cowVoxelMesh: TriMesh,
    jetVoxelMesh: TriMesh,
    highRes: boolean,
  ) {
    this.canvas = canvas;
    this.renderer = renderer;
    this.highRes = highRes;
    this.cowVoxelMesh = cowVoxelMesh;
    this.jetVoxelMesh = jetVoxelMesh;
    this.cowArrowAnchors = selectSurfaceArrowAnchors(cowVoxelMesh, 0.088);
    this.jetArrowAnchors = selectSurfaceArrowAnchors(jetVoxelMesh, 0.80);

    this.spec = highRes
      ? makeGridSpec(112, 68, 68, 0.045)
      : makeGridSpec(64, 42, 42, 0.08);

    this.fdtd = new CpuCowFdtd(this.spec, {
      mesh: cowVoxelMesh,
      targetMatId: MAT_COW,
      yawRad: 0,
      includeGround: true,
    });

    // Three.js scene with pure white studio backdrop, PMREM RoomEnvironment HDRI, soft PCF shadows & ACES Filmic
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0xffffff);

    const pmrem = new THREE.PMREMGenerator(renderer);
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment = envTex;
    this.scene.environmentIntensity = 0.85;
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(34, canvas.width / Math.max(1, canvas.height), 0.1, 50);

    // Studio three-point lighting + crisp soft contact shadows under the hooves
    const hemi = new THREE.HemisphereLight(0xffffff, 0xe8edf4, 0.65);
    this.scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfffaf0, 1.85);
    keyLight.position.set(-2.6, 5.2, 3.2);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(2048, 2048);
    keyLight.shadow.camera.near = 1.0;
    keyLight.shadow.camera.far = 14.0;
    keyLight.shadow.camera.left = -2.6;
    keyLight.shadow.camera.right = 2.6;
    keyLight.shadow.camera.top = 2.4;
    keyLight.shadow.camera.bottom = -2.4;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.015;
    keyLight.shadow.radius = 4.0;
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xeef6ff, 0.75);
    rimLight.position.set(3.5, 3.0, -3.2);
    this.scene.add(rimLight);

    // 3D FDTD Data3DTexture
    this.fieldBytes = new Uint8Array(this.spec.nx * this.spec.ny * this.spec.nz);
    this.fieldTex3D = this.createFieldTex3D(this.spec);

    const domW = this.spec.nx * this.spec.dx;
    const domH = this.spec.ny * this.spec.dx;
    const domD = this.spec.nz * this.spec.dx;
    const groundCells = Math.max(2, Math.round((domH * 0.05) / this.spec.dx));

    this.fieldUniforms = {
      uField3D: { value: this.fieldTex3D },
      uDomSize: { value: new THREE.Vector3(domW, domH, domD) },
      uSimCenter: { value: new THREE.Vector3(domW * 0.52, domH * 0.5, domD * 0.5) },
      uSimYOffset: { value: groundCells * this.spec.dx },
      uFieldBlend: { value: this.fieldBlend },
      uIsJet: { value: 0.0 },
      uGroundSampleY: { value: (groundCells + 2.5) * this.spec.dx },
    };

    // Ground plane: receives real soft contact shadows AND blends live FDTD |E| jet colormap
    const groundGeom = new THREE.PlaneGeometry(4.1, 2.55, 1, 1);
    groundGeom.rotateX(-Math.PI / 2);
    const groundMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.88,
      metalness: 0.0,
    });
    this.patchGroundMaterial(groundMat);
    this.groundMesh = new THREE.Mesh(groundGeom, groundMat);
    this.groundMesh.position.y = 0.0;
    this.groundMesh.receiveShadow = true;
    this.scene.add(this.groundMesh);

    // Dedicated soft contact shadow plane so hooves are unmistakably grounded even under bright studio HDRI
    const contactShadowMat = new THREE.ShadowMaterial({ opacity: 0.26 });
    const contactShadowMesh = new THREE.Mesh(groundGeom, contactShadowMat);
    contactShadowMesh.position.y = 0.0015;
    contactShadowMesh.receiveShadow = true;
    this.scene.add(contactShadowMesh);

    // Target root (holds either the PBR Holstein cow or the generic faceted PEC stealth jet)
    this.scene.add(this.targetRoot);

    // Build generic 16 m PEC stealth jet mesh (scaled to 2.8 m display size)
    const jetGeo = new THREE.BufferGeometry();
    jetGeo.setAttribute('position', new THREE.BufferAttribute(jetVoxelMesh.positions, 3));
    jetGeo.setAttribute('normal', new THREE.BufferAttribute(jetVoxelMesh.normals, 3));
    jetGeo.setIndex(new THREE.BufferAttribute(jetVoxelMesh.indices, 1));
    const jetMat = new THREE.MeshStandardMaterial({
      color: 0x3b4252,
      roughness: 0.35,
      metalness: 0.65,
      flatShading: true,
    });
    this.patchSurfaceFieldMaterial(jetMat, true);
    this.jetModelMesh = new THREE.Mesh(jetGeo, jetMat);
    const jScale = 2.8 / 16.0;
    this.jetModelMesh.scale.setScalar(jScale);
    this.jetModelMesh.position.set(0, 0.58, 0);
    this.jetModelMesh.castShadow = true;
    this.jetModelMesh.visible = false;
    this.targetRoot.add(this.jetModelMesh);

    // Draggable semi-transparent Z-slice plane
    this.sliceMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uField3D: this.fieldUniforms.uField3D,
        uSliceZNorm: { value: 0.5 },
        uOpacity: { value: 0.58 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        precision highp float;
        precision highp sampler3D;
        varying vec2 vUv;
        uniform sampler3D uField3D;
        uniform float uSliceZNorm;
        uniform float uOpacity;
        ${JET_GLSL_FN}
        void main() {
          float emag = texture(uField3D, vec3(vUv.x, vUv.y, clamp(uSliceZNorm, 0.02, 0.98))).r;
          float t = clamp(pow(emag, 0.72) * 1.15, 0.0, 1.0);
          vec3 col = cowJetColormap(t);
          float border = max(
            smoothstep(0.492, 0.5, abs(vUv.x - 0.5)),
            smoothstep(0.492, 0.5, abs(vUv.y - 0.5))
          );
          col = mix(col, vec3(0.12, 0.16, 0.24), border * 0.7);
          float alpha = clamp(uOpacity * (0.12 + 0.74 * t) + border * 0.35, 0.0, 0.85);
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });
    const sliceGeom = new THREE.PlaneGeometry(3.9, 2.05);
    this.sliceMesh = new THREE.Mesh(sliceGeom, this.sliceMat);
    this.sliceMesh.position.set(0, 1.04, 0);
    this.sliceMesh.visible = false;
    this.scene.add(this.sliceMesh);

    // Dense small black 3D vector arrows
    this.arrowGeom = new THREE.BufferGeometry();
    const arrowMat = new THREE.LineBasicMaterial({
      color: 0x0b0f18,
      transparent: true,
      opacity: 0.86,
    });
    this.arrowLines = new THREE.LineSegments(this.arrowGeom, arrowMat);
    this.scene.add(this.arrowLines);
  }

  static async create(canvas: HTMLCanvasElement, opts: { highRes?: boolean } = {}): Promise<ThreeCowRenderer> {
    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    renderer.setSize(canvas.width, canvas.height, false);
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap;

    const cowVoxelMesh = loadHolsteinCowMesh(2.6);
    const jetVoxelMesh = buildGenericStealthJetMesh(16.0);
    const instance = new ThreeCowRenderer(canvas, renderer, cowVoxelMesh, jetVoxelMesh, opts.highRes ?? false);
    await instance.loadPbrHolsteinCow();
    return instance;
  }

  private createFieldTex3D(spec: GridSpec): THREE.Data3DTexture {
    const tex = new THREE.Data3DTexture(this.fieldBytes, spec.nx, spec.ny, spec.nz);
    tex.format = THREE.RedFormat;
    tex.type = THREE.UnsignedByteType;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.unpackAlignment = 1;
    tex.needsUpdate = true;
    return tex;
  }

  private patchSurfaceFieldMaterial(mat: THREE.MeshStandardMaterial, isJet: boolean): void {
    const uniforms = this.fieldUniforms;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uField3D = uniforms.uField3D;
      shader.uniforms.uDomSize = uniforms.uDomSize;
      shader.uniforms.uSimCenter = uniforms.uSimCenter;
      shader.uniforms.uSimYOffset = uniforms.uSimYOffset;
      shader.uniforms.uFieldBlend = uniforms.uFieldBlend;
      shader.uniforms.uIsJet = { value: isJet ? 1.0 : 0.0 };

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vCowWorldPos;
           varying vec3 vCowWorldNorm;`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
           vCowWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
           vCowWorldNorm = normalize(mat3(modelMatrix) * objectNormal);`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           precision highp sampler3D;
           varying vec3 vCowWorldPos;
           varying vec3 vCowWorldNorm;
           uniform sampler3D uField3D;
           uniform vec3 uDomSize;
           uniform vec3 uSimCenter;
           uniform float uSimYOffset;
           uniform float uFieldBlend;
           uniform float uIsJet;
           ${JET_GLSL_FN}`,
        )
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
           vec3 fPos = uIsJet > 0.5
             ? (vCowWorldPos - vec3(0.0, 0.58, 0.0)) * (16.0 / 2.8) + vCowWorldNorm * 0.85
             : vCowWorldPos + vCowWorldNorm * 0.11;
           vec3 fUvw = vec3(
             (fPos.x + uSimCenter.x) / uDomSize.x,
             (fPos.y + uSimYOffset) / uDomSize.y,
             (fPos.z + uSimCenter.z) / uDomSize.z
           );
           float fEmag = texture(uField3D, clamp(fUvw, 0.02, 0.98)).r;
           float fJetT = clamp(pow(fEmag, 0.65) * 1.18, 0.04, 0.99);
           vec3 fJetCol = cowJetColormap(fJetT);
           // Blend photoreal PBR Holstein coat with live FDTD rainbow jet field:
           // In Hero mode (~0.58), preserve the iconic black-and-white Holstein markings & muzzle while
           // tinting the coat and radiating hot FDTD |E| peaks; at 1.0, transition to full ANSYS CFD rainbow.
           if (uIsJet > 0.5) {
             diffuseColor.rgb = mix(diffuseColor.rgb, fJetCol, max(0.75, uFieldBlend));
           } else {
             float memeMix = smoothstep(0.62, 1.0, uFieldBlend);
             float heroMix = smoothstep(0.0, 0.65, uFieldBlend);
             // Coat-preserving field tint: white fur takes rich colormap, dark spots stay dark except at hotspots
             float hotspot = smoothstep(0.45, 0.94, fJetT);
             vec3 coatTinted = diffuseColor.rgb * mix(vec3(1.0), fJetCol * 1.15 + vec3(0.08), 0.78)
               + fJetCol * (0.06 + 0.38 * hotspot);
             vec3 heroCol = mix(diffuseColor.rgb, coatTinted, heroMix);
             diffuseColor.rgb = mix(heroCol, fJetCol, memeMix);
           }`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
           // Physically-driven emissive glow at FDTD |E| hotspots so the surface field radiates over the real cow
           float hotGlow = smoothstep(0.38, 0.95, fJetT) * uFieldBlend * (uIsJet > 0.5 ? 0.35 : 0.42);
           totalEmissiveRadiance += fJetCol * hotGlow;`,
        );
    };
    mat.customProgramCacheKey = () => (isJet ? 'cow3d-jet-pbr-v1' : 'cow3d-holstein-pbr-v1');
    mat.needsUpdate = true;
  }

  private patchGroundMaterial(mat: THREE.MeshStandardMaterial): void {
    const uniforms = this.fieldUniforms;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uField3D = uniforms.uField3D;
      shader.uniforms.uDomSize = uniforms.uDomSize;
      shader.uniforms.uSimCenter = uniforms.uSimCenter;
      shader.uniforms.uFieldBlend = uniforms.uFieldBlend;
      shader.uniforms.uIsJet = uniforms.uIsJet;
      shader.uniforms.uGroundSampleY = uniforms.uGroundSampleY;

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          `#include <common>
           varying vec3 vGroundWorldPos;`,
        )
        .replace(
          '#include <worldpos_vertex>',
          `#include <worldpos_vertex>
           vGroundWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
           precision highp sampler3D;
           varying vec3 vGroundWorldPos;
           uniform sampler3D uField3D;
           uniform vec3 uDomSize;
           uniform vec3 uSimCenter;
           uniform float uFieldBlend;
           uniform float uIsJet;
           uniform float uGroundSampleY;
           ${JET_GLSL_FN}`,
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
           if (uIsJet < 0.5) {
             vec3 gUvw = vec3(
               (vGroundWorldPos.x + uSimCenter.x) / uDomSize.x,
               uGroundSampleY / uDomSize.y,
               (vGroundWorldPos.z + uSimCenter.z) / uDomSize.z
             );
             float gEmag = texture(uField3D, clamp(gUvw, 0.02, 0.98)).r;
             float gT = clamp(0.46 + (pow(gEmag, 0.70) - 0.42) * 0.85, 0.14, 0.99);
             vec3 gJet = cowJetColormap(gT);
             // Clean studio white ground in Photoreal mode -> ANSYS CFD colored slab as fieldBlend rises
             float gMix = smoothstep(0.08, 0.95, uFieldBlend) * 0.88;
             diffuseColor.rgb = mix(vec3(0.975, 0.98, 0.985), gJet, gMix);
           } else {
             diffuseColor.rgb = vec3(0.98, 0.985, 0.99);
           }`,
        );
    };
    mat.customProgramCacheKey = () => 'cow3d-ground-pbr-v1';
    mat.needsUpdate = true;
  }

  private async loadPbrHolsteinCow(): Promise<void> {
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);

    const baseUrl = import.meta.env.BASE_URL || '/';
    const glbUrl = `${baseUrl.replace(/\/$/, '')}/models/holstein-cow-pbr.glb`;

    const gltf = await loader.loadAsync(glbUrl);
    const root = gltf.scene;

    // Rotate so head (+Z) faces -X (left, facing incoming 150 MHz radar wave)
    root.rotation.y = -Math.PI / 2;
    root.updateMatrixWorld(true);

    // Measure raw bounds and scale to 2.60 m nose-to-tail, planting hooves at exact y = 0.000
    const rawBox = new THREE.Box3().setFromObject(root);
    const rawSize = new THREE.Vector3();
    rawBox.getSize(rawSize);
    const scale = 2.6 / Math.max(0.01, rawSize.x);
    root.scale.setScalar(scale);
    root.updateMatrixWorld(true);

    const scaledBox = new THREE.Box3().setFromObject(root);
    const center = new THREE.Vector3();
    scaledBox.getCenter(center);
    root.position.set(-center.x, -scaledBox.min.y, -center.z);
    root.updateMatrixWorld(true);

    let tris = 0;
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.castShadow = true;
        obj.receiveShadow = true;
        const geo = obj.geometry as THREE.BufferGeometry;
        if (geo.index) tris += geo.index.count / 3;
        else if (geo.attributes.position) tris += geo.attributes.position.count / 3;

        const mat = obj.material as THREE.MeshStandardMaterial;
        if (mat && mat.isMeshStandardMaterial) {
          mat.roughness = Math.max(0.55, mat.roughness);
          mat.metalness = Math.min(0.05, mat.metalness);
          this.patchSurfaceFieldMaterial(mat, false);
        }
      }
    });

    this.cowTriangleCount = Math.round(tris);
    this.cowModelGroup = root;
    this.targetRoot.add(root);
  }

  getCowTriangleCount(): number {
    return this.cowTriangleCount;
  }

  getFieldBlend(): number {
    return this.fieldBlend;
  }

  setFieldBlend(blend: number): void {
    this.fieldBlend = Math.max(0, Math.min(1, blend));
    this.fieldUniforms.uFieldBlend.value = this.fieldBlend;
  }

  getTarget(): RadarTargetId {
    return this.target;
  }

  setTarget(target: RadarTargetId, yawDeg = this.yawDeg): void {
    this.target = target;
    this.yawDeg = yawDeg;
    const yawRad = (yawDeg * Math.PI) / 180;
    const isJet = target === 'jet';
    this.fieldUniforms.uIsJet.value = isJet ? 1.0 : 0.0;

    if (this.cowModelGroup) this.cowModelGroup.visible = !isJet;
    this.jetModelMesh.visible = isJet;

    if (!isJet) {
      const spec = this.highRes
        ? makeGridSpec(112, 68, 68, 0.045)
        : makeGridSpec(64, 42, 42, 0.08);
      this.fdtd = new CpuCowFdtd(spec, {
        mesh: this.cowVoxelMesh,
        targetMatId: MAT_COW,
        yawRad,
        includeGround: true,
      });
    } else {
      const spec = this.highRes
        ? makeGridSpec(96, 44, 68, 0.28)
        : makeGridSpec(72, 34, 52, 0.34);
      this.fdtd = new CpuCowFdtd(spec, {
        mesh: this.jetVoxelMesh,
        targetMatId: MAT_PEC,
        yawRad,
        includeGround: false,
      });
    }

    const { nx, ny, nz, dx } = this.fdtd.spec;
    const domW = nx * dx;
    const domH = ny * dx;
    const domD = nz * dx;
    const groundCells = isJet ? 0 : Math.max(2, Math.round((domH * 0.05) / dx));
    const meshMidY = 0.5 * (this.jetVoxelMesh.bounds.minY + this.jetVoxelMesh.bounds.maxY);

    this.fieldBytes = new Uint8Array(nx * ny * nz);
    this.fieldTex3D.dispose();
    this.fieldTex3D = this.createFieldTex3D(this.fdtd.spec);
    this.fieldUniforms.uField3D.value = this.fieldTex3D;
    this.fieldUniforms.uDomSize.value.set(domW, domH, domD);
    this.fieldUniforms.uSimCenter.value.set(domW * (isJet ? 0.54 : 0.52), domH * 0.5, domD * 0.5);
    this.fieldUniforms.uSimYOffset.value = isJet ? domH * 0.5 - meshMidY : groundCells * dx;
    this.fieldUniforms.uGroundSampleY.value = (groundCells + 2.5) * dx;
    this.sliceMat.uniforms.uField3D.value = this.fieldTex3D;

    this.fdtd.step(48);
  }

  setYawDeg(yawDeg: number): void {
    this.yawDeg = yawDeg;
    this.targetRoot.rotation.y = (yawDeg * Math.PI) / 180;
  }

  step(count = 1): void {
    this.fdtd.step(count);
  }

  reset(): void {
    this.fdtd.reset();
  }

  private uploadFieldVolume(): void {
    const { nx, ny, nz } = this.fdtd.spec;
    const eMag = this.fdtd.eMag;
    const sy = nx;
    const sz = nx * ny;
    const iStart = Math.min(nx - 2, this.fdtd.wave.srcX + 5);
    let peak = 0.05;
    for (let k = 4; k < nz - 4; k += 2) {
      const kOff = k * sz;
      for (let j = 4; j < ny - 4; j += 2) {
        const jkOff = kOff + j * sy;
        for (let i = iStart; i < nx - 4; i += 2) {
          const v = eMag[jkOff + i];
          if (v > peak) peak = v;
        }
      }
    }
    const inv = 255 / (peak * 0.88);
    for (let i = 0; i < eMag.length; i++) {
      const v = eMag[i] * inv;
      this.fieldBytes[i] = v > 255 ? 255 : v < 0 ? 0 : v | 0;
    }
    this.fieldTex3D.needsUpdate = true;
  }

  private updateVectorArrows(showVectors: boolean): void {
    this.arrowLines.visible = showVectors && this.fieldBlend > 0.04;
    if (!this.arrowLines.visible) return;

    const verts: number[] = [];
    const isJet = this.target === 'jet';
    const { nx, ny, nz, dx } = this.fdtd.spec;
    const domW = nx * dx;
    const domH = ny * dx;
    const domD = nz * dx;
    const sy = nx;
    const sz = nx * ny;
    const groundCells = isJet ? 0 : Math.max(2, Math.round((domH * 0.05) / dx));

    const pushArrow = (
      x: number, y: number, z: number,
      dxA: number, dyA: number, dzA: number,
      nxN: number, nyN: number, nzN: number,
    ) => {
      const x2 = x + dxA;
      const y2 = y + dyA;
      const z2 = z + dzA;
      verts.push(x, y, z, x2, y2, z2);
      const len = Math.hypot(dxA, dyA, dzA) || 1;
      const ux = dxA / len;
      const uy = dyA / len;
      const uz = dzA / len;
      let sx = nyN * uz - nzN * uy;
      let syW = nzN * ux - nxN * uz;
      let szW = nxN * uy - nyN * ux;
      const sl = Math.hypot(sx, syW, szW) || 1;
      sx /= sl; syW /= sl; szW /= sl;
      const head = len * 0.34;
      const wing = len * 0.17;
      verts.push(x2, y2, z2, x2 - ux * head + sx * wing, y2 - uy * head + syW * wing, z2 - uz * head + szW * wing);
      verts.push(x2, y2, z2, x2 - ux * head - sx * wing, y2 - uy * head - syW * wing, z2 - uz * head - szW * wing);
    };

    const yawRad = (this.yawDeg * Math.PI) / 180;
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    const mesh = isJet ? this.jetVoxelMesh : this.cowVoxelMesh;
    const anchors = isJet ? this.jetArrowAnchors : this.cowArrowAnchors;
    const displayScale = isJet ? 2.8 / 16.0 : 1.0;
    const offsetY = isJet ? 0.58 : 0.0;
    const surfaceLift = 0.015;
    const baseLen = isJet ? 0.14 : 0.088;

    for (let a = 0; a < anchors.length; a++) {
      const v = anchors[a] * 3;
      const lx = mesh.positions[v];
      const ly = mesh.positions[v + 1];
      const lz = mesh.positions[v + 2];
      const rx = lx * cosY + lz * sinY;
      const rz = -lx * sinY + lz * cosY;

      const n0x = mesh.normals[v];
      const n0y = mesh.normals[v + 1];
      const n0z = mesh.normals[v + 2];
      const nxW = n0x * cosY + n0z * sinY;
      const nyW = n0y;
      const nzW = -n0x * sinY + n0z * cosY;

      const wx = rx * displayScale + nxW * surfaceLift;
      const wy = ly * displayScale + offsetY + nyW * surfaceLift;
      const wz = rz * displayScale + nzW * surfaceLift;

      const gi = Math.max(2, Math.min(nx - 3, Math.floor((rx + domW * 0.52) / dx)));
      const gj = Math.max(2, Math.min(ny - 3, Math.floor((ly + groundCells * dx) / dx)));
      const gk = Math.max(2, Math.min(nz - 3, Math.floor((rz + domD * 0.5) / dx)));
      const idx = gi + sy * gj + sz * gk;
      const ey = this.fdtd.ey[idx];
      const ez = this.fdtd.ez[idx];

      let fx = 1.0;
      let fy = Math.max(-0.28, Math.min(0.28, ey * 0.18));
      let fz = Math.max(-0.25, Math.min(0.25, ez * 0.18));
      const dotN = fx * nxW + fy * nyW + fz * nzW;
      fx -= dotN * nxW;
      fy -= dotN * nyW;
      fz -= dotN * nzW;
      const fl = Math.hypot(fx, fy, fz);
      if (fl < 0.15) continue;
      fx /= fl; fy /= fl; fz /= fl;

      pushArrow(wx, wy, wz, fx * baseLen, fy * baseLen, fz * baseLen, nxW, nyW, nzW);
    }

    if (!isJet) {
      const jGround = Math.min(ny - 3, groundCells + 2);
      const nRowsX = 24;
      const nRowsZ = 15;
      for (let iz = 0; iz < nRowsZ; iz++) {
        const wz = -1.12 + (iz / (nRowsZ - 1)) * 2.24;
        for (let ix = 0; ix < nRowsX; ix++) {
          const wx = -1.85 + (ix / (nRowsX - 1)) * 3.70;
          const gi = Math.max(2, Math.min(nx - 3, Math.floor((wx + domW * 0.52) / dx)));
          const gk = Math.max(2, Math.min(nz - 3, Math.floor((wz + domD * 0.5) / dx)));
          const idx = gi + sy * jGround + sz * gk;
          const ez = this.fdtd.ez[idx];
          const deflectZ = Math.max(-0.025, Math.min(0.025, ez * 0.025));
          pushArrow(wx, 0.012, wz, 0.105, 0.0, deflectZ, 0, 1, 0);
        }
      }
    } else {
      for (const wy of [0.35, 1.05]) {
        for (const wz of [-1.05, -0.45, 0.45, 1.05]) {
          for (const wx of [-1.65, -0.95, -0.25, 0.45, 1.15, 1.75]) {
            pushArrow(wx, wy, wz, 0.16, 0.0, 0.0, 0, 1, 0);
          }
        }
      }
    }

    this.arrowGeom.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    this.arrowGeom.computeBoundingSphere();
  }

  render(camera: CameraState, opts: RenderOptions): void {
    const w = this.canvas.width;
    const h = this.canvas.height;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    this.camera.updateProjectionMatrix();

    this.uploadFieldVolume();
    this.updateVectorArrows(opts.showVectors);

    this.sliceMesh.visible = opts.showSlice;
    if (opts.showSlice) {
      this.sliceMesh.position.z = (opts.slicePos * 2.0 - 1.0) * 1.18;
      this.sliceMat.uniforms.uSliceZNorm.value = opts.slicePos;
    }

    const ex = camera.target[0] + camera.distance * Math.cos(camera.pitch) * Math.sin(camera.yaw);
    const ey = camera.target[1] + camera.distance * Math.sin(camera.pitch);
    const ez = camera.target[2] + camera.distance * Math.cos(camera.pitch) * Math.cos(camera.yaw);
    this.camera.position.set(ex, ey, ez);
    this.camera.lookAt(camera.target[0], camera.target[1], camera.target[2]);

    this.renderer.render(this.scene, this.camera);
  }

  stats(): CowHudStats {
    const m = this.fdtd.metrics();
    const { nx, ny, nz, dx, dt } = this.fdtd.spec;
    return {
      backend: this.highRes ? 'Three.js PBR + High-Res 3D FDTD' : 'Three.js PBR + 3D FDTD',
      gridLabel: `${nx}×${ny}×${nz} (${(dx * 100).toFixed(1)} cm)`,
      stepCount: this.fdtd.stepCount,
      simTimeNs: this.fdtd.stepCount * dt * 1e9,
      cowMeanEMag: m.cowMeanEMag,
      cowMaxEMag: m.cowMaxEMag,
    };
  }
}
