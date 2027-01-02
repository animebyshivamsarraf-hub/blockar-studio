import * as THREE from "three";
import type { HandLandmarker } from "@mediapipe/tasks-vision";
import { HandSkeleton3D } from "./HandSkeleton3D";
import { PinchStateMachine, type PinchPhase } from "./PinchStateMachine";
import { liftLandmarks, syntheticHand, XR_TO_MP_JOINTS, type ScreenLandmark } from "./landmarkMapping";
import { GrabController3D } from "../interaction/GrabController3D";
import { FrameGate } from "./frameGate";
import { FrameArrivalWatchdog } from "./frameArrival";
import { MAX_WORKER_RESTARTS, WORKER_INFERENCE_TIMEOUT_MS } from "./workerPolicy";
import { PipelineStatsTracker, noResultAction, shouldEscalateDetectErrors, shouldShowFramingHint, type PipelineSnapshot } from "./pipelineStats";
import type { FrameSource } from "../camera/CameraOwnership";

// WASM and model are bundled locally (public/wasm/, public/models/) —
// no CDN dependency, eliminates "ModuleFactory not set" failures.
const getWasmUrl = () => `${typeof location !== "undefined" ? location.origin : ""}/wasm`;
const getModelUrl = () => `${typeof location !== "undefined" ? location.origin : ""}/models/hand_landmarker.task`;

export type SystemState = "OFF" | "STARTING" | "INITIALIZING" | "TRACKING" | "ERROR";
export type Backend = "NONE" | "WEBXR" | "MEDIAPIPE" | "DEMO";
export type Side = "left" | "right";
export type TrackStatus = "not detected" | "tracking" | "lost" | "reacquiring";

export interface HandInfo { status: TrackStatus; pinch: PinchPhase; ratio: number; grabbing: boolean }
/** Live frame-pipeline evidence, surfaced to the host for the Dev Test Logs. */
export interface PipelineDiagnostics extends PipelineSnapshot {
  /**
   * True when results are flowing but NONE has ever contained landmarks:
   * the pipeline is healthy and the hand is not recognisably framed
   * (too close / cropped / unlit). The host turns this into an actionable
   * framing hint instead of an eternal "Looking for hand…" (round 3).
   */
  framingHint: boolean;
  frameSource: FrameSource;
  workerDelegate: "GPU" | "CPU";
  workerReady: boolean;
  videoReadyState: number;
  videoWidth: number;
  videoHeight: number;
  videoPaused: boolean;
}
export interface HandDiagnostics {
  system: SystemState;
  backend: Backend;
  left: HandInfo;
  right: HandInfo;
  gesture: string;
  session: string;
  fps: number;
  error: string | null;
  labels: { side: Side; x: number; y: number; text: string }[];
  pipeline?: PipelineDiagnostics;
}

/**
 * Strict rear-camera validation. Accept only a confirmed environment camera.
 * Never treats an unlabeled/unknown camera as rear.
 *
 * P0/P1 fix (2026-10-28, branch fix/blockar-p0-handoff): the boolean alone
 * hid WHY a working camera was rejected behind a generic "Camera
 * unavailable". checkEnvironmentStream returns the reason so the host can
 * log it and show a specific message. The no-front-camera rule is unchanged:
 * every non-"ok" reason still fails closed.
 */
export type RearCameraCheck =
  | { ok: true; reason: "ok" }
  | { ok: false; reason: "no-track" | "track-not-live" | "facingMode-not-environment" | "label-no-match" | "enumerate-timeout" };

export async function checkEnvironmentStream(s: MediaStream): Promise<RearCameraCheck> {
  const t = s.getVideoTracks()[0];
  if (!t) return { ok: false, reason: "no-track" };
  if (t.readyState !== "live") return { ok: false, reason: "track-not-live" };
  const settings = t.getSettings?.() ?? {};
  if (settings.facingMode) {
    return settings.facingMode === "environment"
      ? { ok: true, reason: "ok" }
      : { ok: false, reason: "facingMode-not-environment" };
  }
  try {
    // Bounded: a wedged enumerateDevices (seen on Android after permission
    // churn) must fail closed ("not confirmed rear") instead of stalling
    // camera validation forever.
    const devices = await Promise.race([
      navigator.mediaDevices.enumerateDevices(),
      new Promise<MediaDeviceInfo[]>((_, reject) => setTimeout(() => reject(new Error("enumerateDevices timed out")), 3000)),
    ]);
    const dev = devices.find((d) => d.kind === "videoinput" && d.deviceId === settings.deviceId);
    return !!dev?.label && /back|rear|environment/i.test(dev.label)
      ? { ok: true, reason: "ok" }
      : { ok: false, reason: "label-no-match" };
  } catch {
    return { ok: false, reason: "enumerate-timeout" };
  }
}

export async function isEnvironmentStream(s: MediaStream): Promise<boolean> {
  return (await checkEnvironmentStream(s)).ok;
}

export function resolveCursorOwner(
  current: Side | null,
  hands: Record<Side, { pinch: { held: boolean }; status: TrackStatus }>,
  cubeOwner: Side | null,
): Side | null {
  if (current) {
    const o = hands[current];
    if (o.pinch.held && o.status !== "lost" && o.status !== "not detected") return current;
  }
  const cands = (["left", "right"] as Side[]).filter(
    (s) => hands[s].pinch.held && hands[s].status === "tracking" && cubeOwner !== s,
  );
  return cands.includes("right") ? "right" : cands[0] ?? null;
}

const LOST_GRACE_MS = 300; // Bridge Task #3 brief-occlusion grace
const REACQUIRE_FRAMES = 3;
const CUBE_SIZE = 0.08;
// Phone AR must keep the camera/render loop responsive. MediaPipe's
// detectForVideo() is synchronous, so running it on every render frame can
// stall Chrome on mid-range phones. Hand tracking remains responsive at a
// Bridge Task #3: 320x240 inference frames keep mobile inference at 20-30 FPS;
// overlapping frames are dropped by the one-in-flight gate, never queued.
const MP_INTERVAL_MS = 1000 / 30;
const MP_INTERVAL_CPU_MS = 1000 / 20;
const HAND_RENDER_INTERVAL_MS = 1000 / 30;
// Exported for unit testing.
export function isMobileUserAgent(ua: string): boolean {
  return /Android|iPhone|iPad|Mobile/i.test(ua);
}
// Bridge Task #3: GPU first on every device, automatic CPU fallback on
// init/inference failure (worker + desktop paths both implement it).
const DEFAULT_DELEGATE: "GPU" | "CPU" = "GPU";
const HAND_COLORS: Record<Side, number> = { left: 0x7fb8ff, right: 0x4de8ff };

interface HandState {
  side: Side;
  skeleton: HandSkeleton3D;
  ring: THREE.Mesh;
  pinch: PinchStateMachine;
  status: TrackStatus;
  lastSeen: number;
  reacquire: number;
  ratio: number;
  depth: number | null;
  pinchPoint: THREE.Vector3;
}

export class HandSystemRuntime {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private cube: THREE.Mesh;
  private cubeMat: THREE.MeshStandardMaterial;
  private hands: Record<Side, HandState>;
  private grab = new GrabController3D();
  private owner: Side | null = null;

  private system: SystemState = "OFF";
  private backend: Backend = "NONE";
  private session = "idle";
  private error: string | null = null;
  private gesture = "—";

  private stream: MediaStream | null = null;
  private landmarker: HandLandmarker | null = null;
  private handWorker: Worker | null = null;
  private workerReady = false;
  /** Strict one-frame-in-flight gate with generation tokens. */
  private gate = new FrameGate();
  private lastVideoTime = -1;
  private lastVideoAdvanceT = 0;
  private lastMpDetectT = 0;
  private mpIntervalMs = MP_INTERVAL_MS;
  private lastHandRenderT = 0;
  private workerRestarting = false;
  private workerRestartCount = 0;
  // GPU first (DEFAULT_DELEGATE); worker falls back to CPU automatically on failure.
  private workerDelegate: "GPU" | "CPU" = DEFAULT_DELEGATE;
  private lastResultT = 0;
  private recoveryTimer: number | null = null;
  private static readonly MAX_WORKER_RESTARTS = MAX_WORKER_RESTARTS;
  private static readonly WORKER_INFERENCE_TIMEOUT_MS = WORKER_INFERENCE_TIMEOUT_MS;
  private static readonly BITMAP_TIMEOUT_MS = 1200;
  private static readonly RECOVERY_COOLDOWN_MS = 8000;
  private lastSentTimestamp = 0;
  private mpFrame: Partial<Record<Side, ScreenLandmark[]>> = {};
  private lastLandmarkT = 0;
  private mpGeneration = 0;
  /** Which producer feeds hand frames: DOM video, XR raw camera, or nothing (paused). */
  private frameSource: FrameSource = "video";
  private srcW = 640;
  private srcH = 480;
  /** Fired when the DOM video stream stalls/ends so the host can reacquire the camera. */
  onCameraStalled: ((reason: string) => void) | null = null;
  /** Fired once when TRACKING on XR frames but no result ever arrives (frames are not being fed). */
  onNoFrames: (() => void) | null = null;
  /** No-result watchdog for the live frame pipeline (any frame source). */
  private noFrames = new FrameArrivalWatchdog(6000);
  /** Frame-chain counters: which link is broken must be visible, not silent. */
  private stats = new PipelineStatsTracker();
  /** No-result watchdog strikes since the last consumed result. */
  private noResultStrikes = 0;
  private stallReported = false;
  /** True once the current stall episode has used its one free play() retry. */
  private stallPlayRetried = false;
  private xrSession: XRSession | null = null;
  private externalStream = false;
  private xrStartT = 0;
  /** screen-space pinch cursor per hand (XR fallback path) */
  onPinchCursor: ((side: Side, x: number, y: number, held: boolean, point3D?: THREE.Vector3) => void) | null = null;
  /** Lifted MediaPipe pinch point, already in world space. */
  onPinchWorld: ((side: Side, world: THREE.Vector3, held: boolean) => void) | null = null;
  private cursorOwner: Side | null = null;
  /** Fired once when the active construction hand is lost beyond grace. */
  onOwnerLost: (() => void) | null = null;
  private mouse = { x: 0, y: 0, down: false, pinch: 0, inside: false };

  private fps = 0;
  private fpsFrames = 0;
  private fpsT = performance.now();
  private lastEmit = 0;
  private tmp = new THREE.Vector3();

  constructor(
    private canvas: HTMLCanvasElement,
    private video: HTMLVideoElement,
    private overlayRoot: HTMLElement,
    private onDiag: (d: HandDiagnostics) => void,
    private opts: { testCube?: boolean; camera?: THREE.PerspectiveCamera } = {},
  ) {
    const isPhone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: !isPhone });
    // The hand layer is an overlay; on phones a 2x/3x backing buffer wastes
    // GPU time and competes with the camera + main BlockAR renderer.
    this.renderer.setPixelRatio(isPhone ? 1 : Math.min(window.devicePixelRatio, 2));
    this.renderer.xr.enabled = true;
    // BlockAR can provide its construction camera so MediaPipe lifting, hand
    // rendering, and the pinch-to-world transform all share one camera.
    this.camera = this.opts.camera ?? new THREE.PerspectiveCamera(60, 1, 0.01, 50);

    this.scene.add(new THREE.HemisphereLight(0xdfefff, 0x334455, 1.4));
    const dir = new THREE.DirectionalLight(0xffffff, 1.6);
    dir.position.set(0.5, 1, 0.8);
    this.scene.add(dir);

    this.cubeMat = new THREE.MeshStandardMaterial({ color: 0x2f8cff, roughness: 0.35, metalness: 0.1, emissive: 0x000000 });
    this.cube = new THREE.Mesh(new THREE.BoxGeometry(CUBE_SIZE, CUBE_SIZE, CUBE_SIZE), this.cubeMat);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(this.cube.geometry), new THREE.LineBasicMaterial({ color: 0xbfeeff }));
    this.cube.add(edges);
    this.resetCube();
    // The grab-test cube only exists in the Hand Lab; the main builder never spawns it.
    this.cube.visible = this.opts.testCube !== false;
    if (this.cube.visible) this.scene.add(this.cube);

    const mk = (side: Side): HandState => {
      const skeleton = new HandSkeleton3D(HAND_COLORS[side]);
      this.scene.add(skeleton.group);
      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(0.018, 0.003, 10, 48),
        new THREE.MeshBasicMaterial({ color: 0x4de8ff, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false }),
      );
      ring.visible = false;
      ring.renderOrder = 11;
      this.scene.add(ring);
      return { side, skeleton, ring, pinch: new PinchStateMachine(), status: "not detected", lastSeen: 0, reacquire: 0, ratio: 1, depth: null, pinchPoint: new THREE.Vector3() };
    };
    this.hands = { left: mk("left"), right: mk("right") };

    this.resize();
    window.addEventListener("resize", this.resize);
    canvas.addEventListener("pointermove", this.onPointer);
    canvas.addEventListener("pointerdown", this.onPointer);
    canvas.addEventListener("pointerup", this.onPointer);
    canvas.addEventListener("pointerleave", this.onPointer);
    this.renderer.setAnimationLoop(this.frame);
    this.emit(true);
  }

  // ---------- lifecycle ----------
  async start(mode: "auto" | "webxr" | "mediapipe" | "demo", opts: { stream?: MediaStream; frameSource?: FrameSource } = {}) {
    if (this.system === "STARTING" || this.system === "INITIALIZING") return;
    await this.stop();
    this.error = null;
    try {
      let chosen = mode;
      if (mode === "auto") chosen = (await HandSystemRuntime.webxrSupported()) ? "webxr" : "mediapipe";
      // 45s overall startup timeout: never leave the UI stuck at STARTING.
      const startup = (async () => {
        if (chosen === "webxr") await this.startWebXR();
        else if (chosen === "mediapipe") await this.startMediaPipe(opts.stream, opts.frameSource ?? "video");
        else this.startDemo();
      })();
      // The loser of the race must never surface as an unhandled rejection.
      startup.catch(() => { /* the timeout path below reports the failure */ });
      let raceTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          startup,
          new Promise((_, reject) => { raceTimer = setTimeout(() => reject(new Error("Hand tracking startup timed out (45s)")), 45000); }),
        ]);
      } catch (e) {
        // Cooperative abort: invalidate the still-running startup so it
        // stops at its next generation checkpoint instead of mutating a
        // runtime that is about to be torn down (stream, landmarker,
        // worker handlers all key off mpGeneration).
        this.mpGeneration++;
        throw e;
      } finally {
        if (raceTimer) clearTimeout(raceTimer);
      }
      this.set("TRACKING");
      // Fresh liveness window for the new session: counters start at zero
      // and the video-stall clock starts NOW — previously it stayed 0 until
      // the first frame advanced, so a video whose clock never moved was
      // invisible to checkVideoStall forever.
      this.stats.reset();
      this.noResultStrikes = 0;
      this.lastVideoAdvanceT = performance.now();
      this.armFrameArrival(performance.now());
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      this.error = msg;
      await this.teardown();
      this.set("ERROR");
    }
  }

  static async webxrSupported(): Promise<boolean> {
    const xr = (navigator as Navigator & { xr?: XRSystem }).xr;
    // Phones (Chrome Android, iOS) can open immersive-ar but never expose XRInputSource.hand —
    // only headsets do. So phones always use MediaPipe on the camera feed.
    const ua = navigator.userAgent;
    const headset = /OculusBrowser|Quest|Pico|Wolvic|VisionOS/i.test(ua);
    if (!headset && /Android|iPhone|iPad|Mobile/i.test(ua)) return false;
    try { return !!xr && (await xr.isSessionSupported("immersive-ar")); } catch { return false; }
  }

  private async startWebXR() {
    this.backend = "WEBXR"; this.set("STARTING"); this.session = "requesting immersive-ar";
    const xr = (navigator as Navigator & { xr?: XRSystem }).xr;
    if (!xr) throw new Error("WebXR not available in this browser");
    const session = await xr.requestSession("immersive-ar", {
      optionalFeatures: ["hand-tracking", "dom-overlay", "local-floor"],
      domOverlay: { root: this.overlayRoot },
    } as XRSessionInit);
    this.set("INITIALIZING"); this.session = "starting session";
    this.renderer.xr.setReferenceSpaceType("local");
    await this.renderer.xr.setSession(session);
    this.xrSession = session;
    session.addEventListener("end", () => { if (this.xrSession === session) void this.stop(); });
    // place the test cube 45cm in front of the viewer
    const xrCam = this.renderer.xr.getCamera();
    xrCam.getWorldPosition(this.tmp);
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(xrCam.getWorldQuaternion(new THREE.Quaternion()));
    this.cube.position.copy(this.tmp).addScaledVector(fwd, 0.45);
    this.session = "XR session active";
    this.xrStartT = performance.now();
  }

  private async startMediaPipe(external?: MediaStream, frameSource: FrameSource = "video") {
    this.backend = "MEDIAPIPE"; this.set("STARTING");
    this.frameSource = frameSource;
    if (frameSource !== "video") {
      // XR raw-camera (or paused) mode: the XR session owns the camera, so we
      // must not open a competing getUserMedia stream. Frames arrive via submitPixels().
      this.session = frameSource === "xr" ? "XR raw camera frames" : "paused (camera owned by AR)";
      this.set("INITIALIZING");
      const generation = ++this.mpGeneration;
      this.workerRestartCount = 0;
      this.mpIntervalMs = MP_INTERVAL_CPU_MS;
      await this.startMediaPipeWorker(generation);
      if (generation !== this.mpGeneration) throw new Error("Hand tracking startup superseded");
      this.resetCube();
      return;
    }
    this.session = "requesting rear camera";
    let s: MediaStream;
    if (external && external.getVideoTracks().some((t) => t.readyState === "live")) {
      s = external; this.externalStream = true;
    } else try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("Camera API not available (needs HTTPS)");
      // Rear camera only: do not silently switch to front/unspecified camera.
      try {
        s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: "environment" }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } }, audio: false });
      } catch {
        s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } }, audio: false });
      }
    } catch (e: unknown) {
      const name = e instanceof Error ? e.name : "";
      throw new Error(name === "NotAllowedError" ? "Camera permission denied — allow camera access in browser settings" : name === "NotFoundError" ? "No camera found on this device" : `Camera failed: ${e instanceof Error ? e.message : e}`);
    }
    // Strict rear-camera check: never silently accept a front/unknown camera.
    if (!(await isEnvironmentStream(s))) {
      if (!this.externalStream) s.getTracks().forEach((t) => t.stop());
      throw new Error("Rear camera required — the opened camera is not the environment camera. BlockAR never uses the front camera.");
    }
    this.stream = s;
    // Don't reassign srcObject if it's already the same stream (avoids Android freeze),
    // but ALWAYS ensure playback is running — Android can report paused=false
    // while the video element is not actually rendering frames.
    if (this.video.srcObject !== s) {
      this.video.srcObject = s;
    }
    // Race play() against a timeout so a hung play() can't stall startup forever.
    try {
      await Promise.race([
        this.video.play(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("video.play() timed out")), 5000)),
      ]);
    } catch {
      // play() failed or timed out — counted, not silent: startup continues,
      // and the stall watchdog (its clock now starts at TRACKING entry) will
      // retry play() once and then escalate to a camera restore.
      this.stats.playFailed();
    }
    this.session = "camera live";
    this.set("INITIALIZING");
    const isPhone = /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
    const generation = ++this.mpGeneration;
    this.workerRestartCount = 0;

    // Official MediaPipe web samples isolate vision inference in a Worker.
    // On phones this keeps WASM/GPU inference away from the camera + Three.js
    // main thread, which is the important difference from detectAsync alone.
    if (isPhone) {
      this.mpIntervalMs = MP_INTERVAL_CPU_MS;
      await this.startMediaPipeWorker(generation);
      if (generation !== this.mpGeneration) throw new Error("Hand tracking startup superseded");
      this.resetCube();
      return;
    }

    const { FilesetResolver, HandLandmarker } = await import("@mediapipe/tasks-vision");
    const init = (async () => {
      const fileset = await FilesetResolver.forVisionTasks(getWasmUrl());
      const opts = (delegate: "GPU" | "CPU") => ({
        baseOptions: { modelAssetPath: getModelUrl(), delegate },
        runningMode: "LIVE_STREAM" as const,
        numHands: 1,
        minHandDetectionConfidence: 0.40,
        minHandPresenceConfidence: 0.40,
        minTrackingConfidence: 0.35,
        resultCallback: (res: any) => {
          if (generation !== this.mpGeneration || !this.stream) return;
          this.consumeMediaPipeResult(res);
        },
      });
      try {
        this.mpIntervalMs = MP_INTERVAL_MS;
        return await HandLandmarker.createFromOptions(fileset, opts("GPU") as any);
      } catch {
        this.mpIntervalMs = MP_INTERVAL_CPU_MS;
        this.session = "camera live · CPU delegate · reduced rate";
        return await HandLandmarker.createFromOptions(fileset, opts("CPU") as any);
      }
    })();
    const timeout = new Promise<never>((_, r) => setTimeout(() => r(new Error("MediaPipe model load timed out (20s) — check network")), 20000));
    const created = await Promise.race([init, timeout]);
    if (generation !== this.mpGeneration) {
      // Startup was aborted (overall timeout / teardown) while the model
      // loaded: never resurrect a landmarker on a torn-down runtime.
      try { created.close(); } catch { /* ignore */ }
      throw new Error("Hand tracking startup superseded");
    }
    this.landmarker = created;
    this.resetCube();
  }

  private async startMediaPipeWorker(generation: number) {
    try { this.handWorker?.terminate(); } catch { /* ignore */ }
    const worker = new Worker(new URL("./hand-landmarker.worker.ts", import.meta.url), { type: "module" });
    this.handWorker = worker;
    this.workerReady = false;
    this.gate.reset();

    const ready = new Promise<void>((resolve, reject) => {
      // First load on a phone downloads ~19 MB (7.8 MB model + WASM) before
      // READY; 20 s was too tight on mobile networks and produced a spurious
      // "timed out" ERROR. 40 s stays inside the 45 s startup race in start()
      // and the host's 75 s hand-start deadline, so startup remains bounded.
      const timer = window.setTimeout(() => reject(new Error("MediaPipe worker timed out (40s) — check network")), 40000);
      worker.onmessage = (event: MessageEvent) => {
        const data = event.data ?? {};
        // Ignore anything from a superseded worker or session generation.
        if (generation !== this.mpGeneration || worker !== this.handWorker) return;
        if (data.type === "READY") {
          window.clearTimeout(timer);
          this.workerReady = true;
          this.workerRestarting = false;
          this.workerDelegate = data.delegate === "CPU" ? "CPU" : "GPU";
          this.mpIntervalMs = this.workerDelegate === "CPU" ? MP_INTERVAL_CPU_MS : MP_INTERVAL_MS;
          this.lastResultT = performance.now();
          this.session = `${this.sourceLabel()} · MediaPipe worker · ${this.workerDelegate}`;
          resolve();
          return;
        }
        if (data.type === "ERROR") { window.clearTimeout(timer); reject(new Error(data.error ?? "MediaPipe worker failed")); return; }
        // Frame replies: only the current token may clear the in-flight slot.
        const current = typeof data.frameId === "number" && this.gate.finish(data.frameId);
        if (data.type === "RESULT") {
          if (!current) return; // stale result from a timed-out frame
          this.lastResultT = performance.now();
          if (this.workerRestartCount && this.lastResultT - this.lastWorkerRestartT > 30000) this.workerRestartCount = 0;
          this.consumeMediaPipeResult(data.result);
        } else if (data.type === "DROPPED") {
          this.stats.dropped();
        } else if (data.type === "RUNTIME_FALLBACK") {
          this.workerDelegate = "CPU";
          this.mpIntervalMs = MP_INTERVAL_CPU_MS;
          this.error = null;
          this.session = `${this.sourceLabel()} · MediaPipe worker · CPU fallback`;
        } else if (data.type === "DETECT_ERROR") {
          // Previously this only assigned this.error and looped forever:
          // the system stayed TRACKING, the host never saw it (it reacts
          // only to system === "ERROR"), and the user sat in "Looking for
          // hand…" with no evidence. Count it, and after a sustained run
          // restart the worker — a per-frame detection failure is a wedged
          // detector, not a "no hand in frame" signal.
          this.stats.detectError();
          this.error = data.error ?? "MediaPipe worker detection failed";
          if (shouldEscalateDetectErrors(this.stats.consecutiveErrors) && !this.workerRestarting) {
            this.stats.clearConsecutiveErrors();
            this.restartWorker("repeated detection errors");
          }
        }
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        window.clearTimeout(timer);
        if (generation !== this.mpGeneration || worker !== this.handWorker) return;
        if (this.workerReady) { this.restartWorker(`crash: ${event.message || "worker crashed"}`); return; }
        reject(new Error(event.message || "MediaPipe worker crashed"));
      };
    });

    worker.postMessage({ type: "INIT", delegate: this.workerDelegate });
    await ready;
  }

  private lastWorkerRestartT = 0;

  /** Bounded worker restart. Never blocks the render loop; never leaves a terminal state. */
  private restartWorker(reason: string) {
    if (this.backend !== "MEDIAPIPE" || this.workerRestarting) return;
    this.stats.workerRestarted();
    const old = this.handWorker;
    this.handWorker = null;
    this.workerReady = false;
    this.gate.reset();
    try { old?.terminate(); } catch { /* already stopped */ }

    if (this.workerRestartCount >= HandSystemRuntime.MAX_WORKER_RESTARTS) {
      // Limit reached: pause hand tracking, keep everything else alive, and
      // schedule a cooled-down recovery on the CPU delegate.
      this.error = `Hand tracking paused (${reason}). Retrying shortly — touch building remains active.`;
      this.session = "MediaPipe worker paused · cooling down";
      this.set("ERROR");
      this.scheduleRecovery();
      return;
    }
    this.workerRestartCount++;
    this.lastWorkerRestartT = performance.now();
    // Restore the last working backend; after any GPU trouble prefer CPU.
    if (/timeout|crash/i.test(reason) && this.workerRestartCount >= 2) this.workerDelegate = "CPU";
    this.workerRestarting = true;
    this.session = `RESTARTING · MediaPipe worker (${this.workerRestartCount}/${HandSystemRuntime.MAX_WORKER_RESTARTS}) · ${reason}`;
    this.error = null;
    const generation = this.mpGeneration;
    void this.startMediaPipeWorker(generation).then(() => {
      if (generation !== this.mpGeneration || this.backend !== "MEDIAPIPE") return;
      this.workerRestarting = false;
      this.session = `${this.sourceLabel()} · MediaPipe worker · recovered`;
      if (this.system !== "TRACKING") this.set("TRACKING");
    }).catch((e: unknown) => {
      if (generation !== this.mpGeneration || this.backend !== "MEDIAPIPE") return;
      this.workerRestarting = false;
      this.error = e instanceof Error ? e.message : String(e);
      this.restartWorker("init failed");
    });
  }

  private scheduleRecovery() {
    if (this.recoveryTimer != null) return;
    const generation = this.mpGeneration;
    this.recoveryTimer = window.setTimeout(() => {
      this.recoveryTimer = null;
      if (generation !== this.mpGeneration || this.backend !== "MEDIAPIPE") return;
      this.workerRestartCount = 0;
      this.workerDelegate = "CPU";
      this.mpIntervalMs = MP_INTERVAL_CPU_MS;
      this.set("TRACKING");
      this.restartWorker("recovery");
    }, HandSystemRuntime.RECOVERY_COOLDOWN_MS);
  }

  private sourceLabel() {
    return this.frameSource === "xr" ? "XR raw camera" : this.frameSource === "video" ? "camera live" : "paused";
  }

  // ---------- frame arrival watchdog (all live frame sources) ----------
  /**
   * Arm the no-result watchdog whenever TRACKING depends on inference
   * results — DOM video included. Round-1 armed it only for the XR source,
   * which left the phone's actual path (video fallback) with NO end-to-end
   * liveness check: a wedged worker, starving bitmaps, or a per-frame
   * detection failure all presented as one permanent silent "LOST".
   */
  private armFrameArrival(now: number) {
    if (this.backend === "MEDIAPIPE" && this.frameSource !== "none") this.noFrames.arm(now);
    else this.noFrames.disarm();
  }

  /** TRACKING but no inference result arrived in the window → recover or surface a real error, never a silent wait. */
  private checkFrameArrival(now: number) {
    if (this.system !== "TRACKING" || !this.noFrames.check(now)) return;
    // A worker (re)start legitimately needs its init window before the
    // first result can exist — re-arm instead of striking a healthy boot.
    if (this.handWorker && (!this.workerReady || this.workerRestarting)) { this.noFrames.arm(now); return; }
    const action = noResultAction(this.frameSource, this.noResultStrikes, !!this.handWorker);
    if (action === "handoff") {
      this.noFrames.disarm();
      this.error = "AR camera frames are not reaching hand tracking — switching to rear-camera hand mode";
      this.session = "no XR frames · handing camera back";
      this.onNoFrames?.();
      this.set("ERROR");
      return;
    }
    if (action === "restart-worker") {
      this.noResultStrikes++;
      this.session = "no results from worker · restarting it";
      this.noFrames.arm(now);
      this.restartWorker("no results");
      return;
    }
    if (action === "rearm") {
      this.noResultStrikes++;
      this.session = "no results yet · watching";
      this.noFrames.arm(now);
      return;
    }
    if (action === "error") {
      this.noFrames.disarm();
      this.error = "Camera is live but hand detection is producing no results — tap Hand to retry. (Dev Test Logs show the pipeline counters.)";
      this.session = "no results · pipeline stalled";
      this.set("ERROR");
    }
  }

  // ---------- frame ownership ----------
  /** Switch frame producer. Resets stale timestamps / in-flight frames. */
  setFrameSource(src: FrameSource, stream?: MediaStream | null) {
    if (stream !== undefined) this.rebindStream(stream);
    this.frameSource = src;
    this.noResultStrikes = 0;
    if (this.system === "TRACKING") this.armFrameArrival(performance.now());
    this.gate.reset();
    this.lastVideoTime = -1;
    this.lastVideoAdvanceT = performance.now();
    this.lastMpDetectT = 0;
    this.stallReported = false;
    this.stallPlayRetried = false;
    this.mpFrame = {};
    if (this.backend === "MEDIAPIPE") this.session = `${this.sourceLabel()} · MediaPipe worker · ${this.workerDelegate}`;
    this.emit(true);
  }
  getFrameSource(): FrameSource { return this.frameSource; }

  /** Attach a (new) DOM camera stream after XR ends or permissions change. */
  rebindStream(stream: MediaStream | null) {
    if (this.stream && this.stream !== stream && !this.externalStream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = stream;
    this.externalStream = !!stream;
    if (stream) {
      if (this.video.srcObject !== stream) this.video.srcObject = stream;
      void this.video.play().catch(() => { this.stats.playFailed(); });
    }
  }

  /** True when the hand pipeline is ready to accept another external frame. */
  wantsExternalFrame(now = performance.now()): boolean {
    return this.system === "TRACKING" && this.backend === "MEDIAPIPE" && this.frameSource === "xr"
      && !!this.handWorker && this.workerReady && !this.gate.busy() && now - this.lastMpDetectT >= this.mpIntervalMs;
  }

  /** Feed one RGBA frame from the XR raw camera. Buffer ownership transfers to the worker. */
  submitPixels(pixels: Uint8Array, width: number, height: number, now = performance.now()): boolean {
    if (!this.wantsExternalFrame(now)) return false;
    const id = this.gate.begin(now);
    if (id == null) return false;
    this.lastMpDetectT = now;
    this.srcW = width; this.srcH = height;
    this.gate.toWorker(id, now);
    try {
      const ts = Math.max(this.lastSentTimestamp + 1, Math.round(now));
      this.lastSentTimestamp = ts;
      const buf = pixels.buffer as ArrayBuffer;
      this.handWorker!.postMessage({ type: "FRAME", frameId: id, pixels: buf, width, height, timestampMs: ts }, [buf]);
      this.stats.frameSubmitted();
      return true;
    } catch {
      this.gate.finish(id);
      return false;
    }
  }

  private startDemo() {
    this.backend = "DEMO"; this.session = "mouse demo (move = hand, hold click = pinch)";
    this.resetCube();
  }

  async stop() {
    await this.teardown();
    this.set("OFF");
  }

  private async teardown() {
    this.mpGeneration++;
    const s = this.xrSession; this.xrSession = null;
    if (s) {
      // A wedged session.end() must not hang stop()/start() — cap the wait;
      // the session's own 'end' event completes the teardown asynchronously.
      try { await Promise.race([s.end(), new Promise<void>((r) => setTimeout(r, 3000))]); } catch { /* already ended */ }
    }
    this.noFrames.disarm();
    const keepExternalVideo = this.externalStream;
    if (!keepExternalVideo) this.stream?.getTracks().forEach((t) => t.stop());
    this.externalStream = false;
    this.stream = null;
    if (!keepExternalVideo) this.video.srcObject = null;
    try { this.landmarker?.close(); } catch { /* ignore */ }
    this.landmarker = null;
    if (this.handWorker) {
      try { this.handWorker.postMessage({ type: "STOP" }); } catch { /* ignore */ }
      this.handWorker.terminate();
      this.handWorker = null;
    }
    if (this.recoveryTimer != null) { window.clearTimeout(this.recoveryTimer); this.recoveryTimer = null; }
    this.workerReady = false;
    this.gate.reset();
    this.noResultStrikes = 0;
    this.workerRestarting = false;
    this.workerRestartCount = 0;
    this.workerDelegate = DEFAULT_DELEGATE;
    this.frameSource = "video";
    this.stallReported = false;
    this.stallPlayRetried = false;
    this.mpFrame = {};
    this.lastVideoTime = -1;
    this.lastMpDetectT = 0;
    this.lastSentTimestamp = 0;
    this.mpIntervalMs = MP_INTERVAL_MS;
    this.lastHandRenderT = 0;
    this.backend = "NONE";
    this.session = "idle";
    if (this.grab.active) this.grab.releaseGrab();
    this.owner = null;
    for (const h of Object.values(this.hands)) {
      h.pinch.reset(); h.status = "not detected"; h.skeleton.update(null); h.ring.visible = false; h.depth = null;
    }
  }

  resetCube() {
    if (this.grab.active) this.grab.releaseGrab();
    this.owner = null;
    this.camera.updateMatrixWorld();
    this.cube.position.set(0.05, -0.03, -0.5);
    this.cube.rotation.set(0.4, 0.6, 0);
  }

  dispose() {
    void this.teardown();
    this.renderer.setAnimationLoop(null);
    window.removeEventListener("resize", this.resize);
    this.canvas.removeEventListener("pointermove", this.onPointer);
    this.canvas.removeEventListener("pointerdown", this.onPointer);
    this.canvas.removeEventListener("pointerup", this.onPointer);
    this.canvas.removeEventListener("pointerleave", this.onPointer);
    Object.values(this.hands).forEach((h) => h.skeleton.dispose());
    this.renderer.dispose();
  }

  getSystem(): SystemState { return this.system; }
  getError(): string | null { return this.error; }

  private set(s: SystemState) { this.system = s; this.emit(true); }

  private resize = () => {
    const W = window.innerWidth, H = window.innerHeight;
    this.camera.aspect = W / H;
    this.camera.updateProjectionMatrix();
    if (!this.renderer.xr.isPresenting) this.renderer.setSize(W, H, false);
  };

  private onPointer = (e: PointerEvent) => {
    this.mouse.x = e.clientX; this.mouse.y = e.clientY;
    if (e.type === "pointerdown") this.mouse.down = true;
    if (e.type === "pointerup") this.mouse.down = false;
    this.mouse.inside = e.type !== "pointerleave";
  };

  // ---------- per-frame pipeline ----------
  private frame = (_t: number, xrFrame?: XRFrame) => {
    const now = performance.now();
    this.fpsFrames++;
    if (now - this.fpsT >= 500) { this.fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsT)); this.fpsFrames = 0; this.fpsT = now; }

    const samples: Partial<Record<Side, THREE.Vector3[]>> = {};
    // The camera stall watchdog also runs in ERROR state (worker cooldown):
    // the DOM camera is independent of the worker, so a frozen camera must
    // still escalate to a stream restore instead of going unobserved.
    if (this.system === "TRACKING" || this.system === "ERROR") this.checkVideoStall(now);
    if (this.system === "TRACKING") {
      this.checkWorkerWatchdog(now);
      this.checkFrameArrival(now);
      if (this.backend === "WEBXR" && xrFrame) this.sampleXR(xrFrame, samples);
      else if (this.backend === "MEDIAPIPE") this.sampleMediaPipe(now, samples);
      else if (this.backend === "DEMO") this.sampleDemo(samples);
    }
    const cam = this.renderer.xr.isPresenting ? this.renderer.xr.getCamera() : this.camera;
    for (const side of ["left", "right"] as Side[]) this.processHand(this.hands[side], samples[side] ?? null, now, cam);

    // Only one hand may feed construction. Same-frame pinch ties go to right.
    this.cursorOwner = resolveCursorOwner(this.cursorOwner, this.hands, this.owner);

    // cube hover feedback
    const near = (["left", "right"] as Side[]).some((s) => this.hands[s].status === "tracking" && this.isNearCube(this.hands[s], cam));
    this.cubeMat.emissive.setHex(this.owner ? 0x5a1040 : near ? 0x0c3550 : 0x000000);
    if (!this.owner) this.cube.rotation.y += 0.004;

    const shouldRender = this.renderer.xr.isPresenting || now - this.lastHandRenderT >= HAND_RENDER_INTERVAL_MS;
    if (shouldRender) {
      this.lastHandRenderT = now;
      this.renderer.render(this.scene, this.camera);
    }
    this.emit(false, cam);
  };

  private sampleXR(frame: XRFrame, out: Partial<Record<Side, THREE.Vector3[]>>) {
    const ref = this.renderer.xr.getReferenceSpace();
    const session = this.xrSession;
    if (!ref || !session || !frame.getJointPose) return;
    for (const src of Array.from(session.inputSources)) {
      if (!src.hand || (src.handedness !== "left" && src.handedness !== "right")) continue;
      const pts: THREE.Vector3[] = [];
      for (const name of XR_TO_MP_JOINTS) {
        const space = src.hand.get(name);
        const pose = space ? frame.getJointPose(space, ref) : undefined;
        if (!pose) { pts.length = 0; break; }
        const p = pose.transform.position;
        pts.push(new THREE.Vector3(p.x, p.y, p.z));
      }
      if (pts.length === 21) out[src.handedness] = pts;
    }
    const n = Array.from(session.inputSources).filter((s) => s.hand).length;
    this.session = n ? `XR session active · ${n} hand input(s)` : "XR session active · no native hands — switching to MediaPipe…";
    if (!n) this.session = "XR session active · LIMITED: no native 3D hand joints on this device";
  }

  private checkWorkerWatchdog(now: number) {
    if (this.backend !== "MEDIAPIPE" || !this.handWorker || this.workerRestarting) return;
    // A frame stuck in createImageBitmap is simply invalidated (its token dies);
    // a frame stuck inside the worker means inference hung → restart the worker.
    const expired = this.gate.expire(now, HandSystemRuntime.BITMAP_TIMEOUT_MS, HandSystemRuntime.WORKER_INFERENCE_TIMEOUT_MS);
    if (expired === "worker") this.restartWorker("inference timeout");
  }

  /** Detect a DOM camera stream that stopped producing frames (XR grabbed it, permission revoked, track ended). */
  private checkVideoStall(now: number) {
    if (this.backend !== "MEDIAPIPE" || this.frameSource !== "video" || this.stallReported) return;
    const track = this.stream?.getVideoTracks()[0];
    const ended = !track || track.readyState === "ended";
    const stalled = this.lastVideoAdvanceT > 0 && now - this.lastVideoAdvanceT > 2500;
    if (!ended && !stalled) return;
    // One free play() retry per stall episode: the element may just be paused
    // after a tab switch. If it stays paused/frozen after that, fall through
    // and escalate — resetting the timer here every time would mask a wedged
    // decoder forever and the camera would never recover.
    if (!ended && this.video.paused && !this.stallPlayRetried) {
      this.stallPlayRetried = true;
      void this.video.play().catch(() => { this.stats.playFailed(); });
      this.lastVideoAdvanceT = now;
      return;
    }
    this.stallReported = true;
    this.mpFrame = {};
    this.session = ended ? "camera stream ended · waiting for camera" : "camera stalled · waiting for frames";
    this.onCameraStalled?.(ended ? "ended" : "stalled");
  }

  private sampleMediaPipe(now: number, out: Partial<Record<Side, THREE.Vector3[]>>) {
    const lm = this.landmarker, v = this.video;
    if (this.frameSource === "video" && (lm || this.handWorker) && v.readyState >= 2) {
      const advanced = v.currentTime !== this.lastVideoTime;
      if (advanced) { this.lastVideoTime = v.currentTime; this.lastVideoAdvanceT = now; if (this.stallReported) { this.stallReported = false; } this.stallPlayRetried = false; }
      // Don't depend exclusively on currentTime advancing (some devices report a
      // frozen clock); a slow refresh of a repeated frame is harmless.
      const due = now - this.lastMpDetectT >= (advanced ? this.mpIntervalMs : Math.max(this.mpIntervalMs, 400));
      if (due) {
        if (this.handWorker) {
          if (this.workerReady) this.submitVideoFrame(v, now);
        } else if (lm) {
          this.lastMpDetectT = now;
          this.srcW = v.videoWidth || 640; this.srcH = v.videoHeight || 480;
          try { (lm as any).detectAsync(v, now); } catch { /* transient detector error must never stop the loop */ }
        }
      }
    }

    if (this.lastLandmarkT && now - this.lastLandmarkT > LOST_GRACE_MS) this.mpFrame = {};
    const W = window.innerWidth, H = window.innerHeight;
    const sc = Math.max(W / this.srcW, H / this.srcH);
    const imgW = this.srcW * sc;
    for (const side of ["left", "right"] as Side[]) {
      const pts = this.mpFrame[side];
      if (!pts) continue;
      const h = this.hands[side];
      const lifted = liftLandmarks(pts, this.camera, W, H, h.depth, imgW);
      h.depth = lifted.depth;
      out[side] = lifted.points;
    }
  }

  /** One-in-flight video submission guarded by a generation token. */
  private submitVideoFrame(v: HTMLVideoElement, now: number) {
    const id = this.gate.begin(now);
    if (id == null) return;
    this.lastMpDetectT = now;
    const vw = v.videoWidth || 640, vh = v.videoHeight || 480;
    // Aspect-preserved 320x240 inference frame (Bridge Task #3).
    const sc = Math.min(320 / vw, 240 / vh);
    createImageBitmap(v, { resizeWidth: Math.max(2, Math.round(vw * sc)), resizeHeight: Math.max(2, Math.round(vh * sc)), resizeQuality: "low" }).then((bitmap) => {
      // Token dead (timed out, reset, source switched) → discard permanently.
      const worker = this.handWorker;
      if (!worker || !this.workerReady || this.frameSource !== "video" || !this.gate.toWorker(id, performance.now())) {
        try { bitmap.close(); } catch { /* ignore */ }
        return;
      }
      this.srcW = vw; this.srcH = vh;
      try {
        const ts = Math.max(this.lastSentTimestamp + 1, Math.round(now));
        this.lastSentTimestamp = ts;
        worker.postMessage({ type: "FRAME", frameId: id, bitmap, timestampMs: ts }, [bitmap]);
        this.stats.frameSubmitted();
      } catch {
        try { bitmap.close(); } catch { /* ignore */ }
        this.gate.finish(id);
      }
    }).catch(() => { this.stats.bitmapFailed(); this.gate.finish(id); });
  }

  private consumeMediaPipeResult(res: any) {
    this.noFrames.fed(performance.now());
    this.noResultStrikes = 0;
    this.stats.result(performance.now(), Array.isArray(res?.landmarks) ? res.landmarks.length : 0);
    const W = window.innerWidth, H = window.innerHeight;
    const vw = this.srcW, vh = this.srcH;
    const sc = Math.max(W / vw, H / vh);
    const ox = (vw * sc - W) / 2, oy = (vh * sc - H) / 2;
    const mirrored = !this.isRearCamera();
    const next: Partial<Record<Side, ScreenLandmark[]>> = {};

    res?.landmarks?.forEach((hand: Array<{ x: number; y: number; z: number }>, i: number) => {
      const label = res?.handedness?.[i]?.[0]?.categoryName?.toLowerCase();
      let side: Side = label === "left" ? "left" : "right";
      if (!mirrored) side = side === "left" ? "right" : "left";
      if (next[side]) side = side === "left" ? "right" : "left";
      next[side] = hand.map((p) => ({
        x: (mirrored ? 1 - p.x : p.x) * vw * sc - ox,
        y: p.y * vh * sc - oy,
        z: p.z,
      }));
    });

    const nowMs = performance.now();
    if (Object.keys(next).length) {
      // Anti-flicker EMA (alpha 0.45) per landmark; fresh hand starts unsmoothed.
      for (const side of ["left", "right"] as Side[]) {
        const pts = next[side]; const prev = this.mpFrame[side];
        if (pts && prev && prev.length === pts.length && nowMs - this.lastLandmarkT <= LOST_GRACE_MS) {
          next[side] = pts.map((p, i) => ({
            x: prev[i]!.x + (p.x - prev[i]!.x) * 0.45,
            y: prev[i]!.y + (p.y - prev[i]!.y) * 0.45,
            z: prev[i]!.z + (p.z - prev[i]!.z) * 0.45,
          }));
        }
      }
      this.mpFrame = next;
      this.lastLandmarkT = nowMs;
    } else if (nowMs - this.lastLandmarkT > LOST_GRACE_MS) {
      this.mpFrame = {}; // 300ms grace over: hand truly lost
    } // else keep last landmarks through brief occlusion / motion blur
  }

  private isRearCamera(): boolean {
    if (this.frameSource === "xr") return true;
    const t = this.stream?.getVideoTracks()[0];
    const fm = t?.getSettings().facingMode;
    return fm ? fm === "environment" : false;
  }

  private sampleDemo(out: Partial<Record<Side, THREE.Vector3[]>>) {
    if (!this.mouse.inside) return;
    this.mouse.pinch += ((this.mouse.down ? 1 : 0) - this.mouse.pinch) * 0.35;
    const W = window.innerWidth, H = window.innerHeight;
    const pts = syntheticHand(this.mouse.x, this.mouse.y, 150, this.mouse.pinch);
    const h = this.hands.right;
    const lifted = liftLandmarks(pts, this.camera, W, H, h.depth, W);
    h.depth = lifted.depth;
    out.right = lifted.points;
  }

  private processHand(h: HandState, pts: THREE.Vector3[] | null, now: number, cam: THREE.Camera) {
    const owns = this.owner === h.side;
    if (!pts) {
      if (h.status === "tracking" || h.status === "reacquiring") {
        if (now - h.lastSeen > LOST_GRACE_MS) {
          h.status = "lost";
          h.skeleton.update(null);
          h.ring.visible = false;
          if (owns) { this.grab.freeze(); this.gesture = `${h.side} lost — cube frozen`; }
          else h.pinch.reset();
          if (this.cursorOwner === h.side) this.onOwnerLost?.();
        }
      }
      return;
    }

    h.lastSeen = now;
    h.skeleton.update(pts);
    h.pinchPoint.addVectors(h.skeleton.joint(4), h.skeleton.joint(8)).multiplyScalar(0.5);

    if (h.status === "lost" || h.status === "not detected") {
      h.status = h.status === "lost" ? "reacquiring" : "tracking";
      h.reacquire = 0;
    }
    if (h.status === "reacquiring") {
      if (++h.reacquire < REACQUIRE_FRAMES) return;
      h.status = "tracking";
      if (owns) { this.grab.rebase(h.pinchPoint); this.gesture = `${h.side} reacquired — resumed`; }
    }

    const palm = pts[0]!.distanceTo(pts[9]!) || 1e-3;
    h.ratio = pts[4]!.distanceTo(pts[8]!) / palm;
    const prev = h.pinch.phase;
    const phase = h.pinch.update(h.ratio);

    if (phase === "PINCHED" && prev === "PINCHING") {
      if (!this.owner && this.isNearCube(h, cam)) {
        this.grab.startGrab(h.pinchPoint, this.cube.position, ["cube"], h.side);
        this.owner = h.side;
        this.gesture = `${h.side} GRAB cube`;
      } else this.gesture = `${h.side} pinch (no target)`;
    }
    if (this.owner === h.side && h.pinch.held) {
      const p = this.grab.updatePosition(h.pinchPoint);
      if (p) this.cube.position.lerp(p, 0.7);
    }
    if (phase === "RELEASED") {
      if (this.owner === h.side) { this.grab.releaseGrab(); this.owner = null; this.gesture = `${h.side} released — cube dropped`; }
      else this.gesture = `${h.side} released`;
    }

    // pinch ring
    const showRing = phase === "PINCHING" || phase === "PINCHED" || phase === "RELEASING";
    h.ring.visible = showRing;
    if (showRing) {
      h.ring.position.copy(h.pinchPoint);
      cam.getWorldPosition(this.tmp);
      h.ring.lookAt(this.tmp);
      const grabbing = this.owner === h.side;
      (h.ring.material as THREE.MeshBasicMaterial).color.setHex(grabbing ? 0x4dff88 : phase === "PINCHING" ? 0x9ff6ff : 0x4dffd2);
      h.ring.scale.setScalar(phase === "PINCHING" ? 1.4 : grabbing ? 1.15 : 1);
    }
    h.skeleton.setColor(this.owner === h.side ? 0x7dffb0 : HAND_COLORS[h.side]);

    const active: Side | null = this.cursorOwner
      ?? (this.hands.right.status === "tracking" ? "right" : this.hands.left.status === "tracking" ? "left" : null);
    if (this.owner !== h.side && active === h.side) {
      this.onPinchWorld?.(h.side, h.pinchPoint.clone(), h.pinch.held);
      if (this.onPinchCursor) {
        const sp = h.pinchPoint.clone().project(cam);
        this.onPinchCursor(
          h.side,
          (sp.x + 1) / 2 * window.innerWidth,
          (1 - sp.y) / 2 * window.innerHeight,
          h.pinch.held,
          h.pinchPoint.clone(),
        );
      }
    }
  }

  private isNearCube(h: HandState, cam: THREE.Camera): boolean {
    if (this.opts.testCube === false) return false;
    const d = h.pinchPoint.distanceTo(this.cube.position);
    if (d < CUBE_SIZE * 0.9 + 0.03) return true;
    if (this.backend === "WEBXR") return false;
    // optical backends: depth is estimated, so also accept screen-space overlap
    const a = h.pinchPoint.clone().project(cam), b = this.cube.position.clone().project(cam);
    const W = window.innerWidth, H = window.innerHeight;
    const px = Math.hypot((a.x - b.x) * W / 2, (a.y - b.y) * H / 2);
    const camPos = new THREE.Vector3(); cam.getWorldPosition(camPos);
    const dist = camPos.distanceTo(this.cube.position);
    const radiusPx = (CUBE_SIZE / (2 * dist * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)))) * H;
    return px < radiusPx * 1.3 + 12;
  }

  /** Live frame-chain evidence: counters + video/worker state, for the Dev Test Logs. */
  getPipelineStats(now = performance.now()): PipelineDiagnostics {
    const snap = this.stats.snapshot(now);
    return {
      ...snap,
      framingHint: shouldShowFramingHint(snap),
      frameSource: this.frameSource,
      workerDelegate: this.workerDelegate,
      workerReady: this.workerReady,
      videoReadyState: this.video.readyState,
      videoWidth: this.video.videoWidth,
      videoHeight: this.video.videoHeight,
      videoPaused: this.video.paused,
    };
  }

  private emit(force: boolean, cam: THREE.Camera = this.camera) {
    const now = performance.now();
    if (!force && now - this.lastEmit < 100) return;
    this.lastEmit = now;
    const info = (h: HandState): HandInfo => ({ status: h.status, pinch: h.pinch.phase, ratio: h.ratio, grabbing: this.owner === h.side });
    const labels: HandDiagnostics["labels"] = [];
    if (!this.renderer.xr.isPresenting) {
      for (const h of Object.values(this.hands)) {
        if (!h.ring.visible) continue;
        const p = h.pinchPoint.clone().project(cam);
        labels.push({ side: h.side, x: (p.x + 1) / 2 * window.innerWidth, y: (1 - p.y) / 2 * window.innerHeight, text: this.owner === h.side ? "PINCH - GRAB" : h.pinch.phase === "PINCHING" ? "PINCH…" : "PINCH" });
      }
    }
    this.onDiag({
      system: this.system, backend: this.backend, left: info(this.hands.left), right: info(this.hands.right),
      gesture: this.gesture, session: this.session, fps: this.fps, error: this.error, labels,
      pipeline: this.getPipelineStats(now),
    });
  }
}
