import { detectDeviceCapabilities, deviceTelemetry, type CapabilityReport } from "./device/CapabilityDetector";
import { FALLBACK_LIMITATION } from "./hand/MediaPipeFallbackAdapter";
import { useEffect, useRef, useState } from "react";
import { Box, Camera, Check, Circle, Cylinder, Hand, Move, Paintbrush, Redo2, Save, FolderOpen, Trash2, Triangle, Undo2, Group, ScanLine, Pointer } from "lucide-react";
import { COLORS, createEngine, type Engine, type Mode, type Shape } from "./engine";
import { cn } from "@/lib/utils";
import { HandSystemRuntime, checkEnvironmentStream } from "./hand/HandSystemRuntime";
import { DiagnosticsOverlay, diagnosticsStore } from "./DiagnosticsOverlay";
import { aiBuild } from "@/lib/ai-build.functions";
import { cameraReducer, frameSourceFor, handsPausedByXR, initialCameraState, needsFreshStream, xrHandoffAction, type CameraEvent, type CameraState } from "./camera/CameraOwnership";
import { RawFrameWatchdog } from "./camera/RawFrameWatchdog";
import { FrameProgressTracker } from "./camera/frameStall";
import { settleWithin, startStartupDeadline } from "./hand/startupGuards";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
import { Sparkles, Loader2, X, Spline, Play, Square, ArrowUp, ArrowDown, Repeat, Eye, Wand2 } from "lucide-react";

type Stage = "welcome" | "permission" | "scanning" | "build";
const SAVE_KEY = "blockar:world";

const SHAPES: { id: Shape; label: string; Icon: typeof Box }[] = [
  { id: "cube", label: "Cube", Icon: Box },
  { id: "pyramid", label: "Roof", Icon: Triangle },
  { id: "cylinder", label: "Tower", Icon: Cylinder },
  { id: "sphere", label: "Tree", Icon: Circle },
  { id: "slab", label: "Slab", Icon: Box },
];
const MODES: { id: Mode; label: string; Icon: typeof Box; hint: string }[] = [
  { id: "build", label: "Build", Icon: Box, hint: "Tap to place · drag or PINCH + MOVE to build a line or wall" },
  { id: "grab", label: "Grab", Icon: Hand, hint: "Pinch to Grab · drag a block to move it" },
  { id: "move", label: "Move", Icon: Move, hint: "Drag a block to move it · drag empty space to orbit" },
  { id: "delete", label: "Delete", Icon: Trash2, hint: "Tap or swipe across blocks to delete" },
  { id: "paint", label: "Paint", Icon: Paintbrush, hint: "Tap or swipe blocks to repaint with selected color" },
  { id: "group", label: "Group Move", Icon: Group, hint: "Drag a structure to move all connected blocks" },
  { id: "track", label: "Track", Icon: Spline, hint: "PINCH + MOVE to draw track · RELEASE to finish · or tap spots" },
];
const DEMO = [
  { x: -6, y: 0, z: 4 }, { x: -2, y: 0, z: 5 }, { x: 3, y: 2, z: 5 }, { x: 6, y: 7, z: 3 }, { x: 7, y: 8, z: -1 },
  { x: 4, y: 3, z: -5 }, { x: 0, y: 1, z: -6 }, { x: -3, y: 4, z: -4 }, { x: -2, y: 5, z: 0 }, { x: -6, y: 2, z: 1 },
];

function Logo({ className }: { className?: string }) {
  return (
    <div className={cn("relative", className)}>
      <div className="absolute inset-0 rotate-45 rounded-lg bg-gradient-to-br from-brand-cyan via-brand-violet to-brand-pink opacity-90 blur-[1px]" />
      <Box className="relative h-full w-full p-[18%] text-foreground" strokeWidth={2.2} />
    </div>
  );
}

export function BlockAR() {
  const [stage, setStage] = useState<Stage>("welcome");
  const [camOk, setCamOk] = useState(false);
  const [camErr, setCamErr] = useState<string | null>(null);
  const [xrOk, setXrOk] = useState(false);
  const [mode, setMode] = useState<Mode>("build");
  const [shape, setShape] = useState<Shape>("cube");
  const [color, setColor] = useState<string>(COLORS[0]!);
  const [info, setInfo] = useState({ count: 0, canUndo: false, canRedo: false });
  const [hint, setHint] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [guide, setGuide] = useState(true);
  const [size, setSize] = useState<"S" | "M" | "L">("M");
  const [hand, setHand] = useState<"off" | "starting" | "initializing" | "on" | "error">("off");
  const [backendType, setBackendType] = useState<"WEBXR HANDS" | "MEDIAPIPE FALLBACK">("MEDIAPIPE FALLBACK");
  const [handError, setHandError] = useState<string | null>(null);
  const [handSeen, setHandSeen] = useState(false);
  const [pinch, setPinch] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiText, setAiText] = useState("");
  const [aiBusy, setAiBusy] = useState(false);
  const [trackN, setTrackN] = useState(0);
  const [loop, setLoop] = useState(false);
  const [riding, setRiding] = useState(false);
  const [pov, setPov] = useState(true);
  const [speed, setSpeed] = useState(0);
  const [handStatus, setHandStatus] = useState<"tracking" | "pinching" | "grabbing" | "lost" | "frozen" | "reacquiring" | "error">("lost");
  const [capability, setCapability] = useState<CapabilityReport | null>(null);
  const [debugOpen, setDebugOpen] = useState(false);
  const [menuPanel, setMenuPanel] = useState<null | "settings" | "help">(null);
  const [layerY, setLayerY] = useState(0);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveSlot, setSaveSlot] = useState(1);
  const [savedMsg, setSavedMsg] = useState(false);
  const [vrSplit, setVrSplit] = useState(false);
  const [drive, setDrive] = useState(false);
  const [car, setCar] = useState({ x: 0, z: 6, angle: 0, speed: 0, damage: 0 });
  const carRef = useRef({ x: 0, z: 6, angle: 0, speed: 0, damage: 0, gas: false, brake: false, steer: 0 });
  const [carCam, setCarCam] = useState<"Chase" | "Cockpit">("Chase");
  const [depth, setDepth] = useState<{on:boolean;meters:number|null}>({on:false,meters:null});
  const joyRef = useRef<{ x: number; y: number } | null>(null);
  const [camOwner, setCamOwner] = useState<CameraState>(initialCameraState);
  const camState = useRef<CameraState>(initialCameraState);
  const [rawPending, setRawPending] = useState(false);
  const [xrLive, setXrLive] = useState(false);
  // The camera pill must reflect the engine's REAL XR state even if an
  // onXRStateChange event is ever missed or arrives out of order: resync
  // directly from the engine on an interval (no rerender when unchanged).
  useEffect(() => {
    if (stage !== "build") return;
    const id = window.setInterval(() => {
      const live = engine.current?.isXR() ?? false;
      setXrLive((prev) => (prev === live ? prev : live));
    }, 500);
    return () => window.clearInterval(id);
  }, [stage]);
  const lastStatusUpdate = useRef<number>(0);
  const pendingStatus = useRef<string | null>(null);

  // Debounced hand status updater (prevents UI flicker)
  const setDebouncedHandStatus = (status: "tracking" | "pinching" | "grabbing" | "lost" | "frozen" | "reacquiring") => {
    const now = performance.now();
    pendingStatus.current = status;
    if (now - lastStatusUpdate.current > 120 || status === "frozen" || status === "grabbing") {
      lastStatusUpdate.current = now;
      setHandStatus(status);
    } else {
      setTimeout(() => {
        if (pendingStatus.current === status) {
          lastStatusUpdate.current = performance.now();
          setHandStatus(status);
        }
      }, 120);
    }
  };
  const handCanvas = useRef<HTMLCanvasElement>(null);
  const stopHands = useRef<(() => void) | null>(null);
  const handRuntime = useRef<HandSystemRuntime | null>(null);
  /** Throttle for pipeline-counter telemetry (the diag callback fires ~10×/s). */
  const lastStatsLog = useRef(0);
  /** Results flowing but no hand recognisably framed — actionable hint state. */
  const [framingHint, setFramingHint] = useState(false);
  const framingHintRef = useRef(false);
  const [handLabels, setHandLabels] = useState<{ side: string; x: number; y: number; text: string }[]>([]);
  const [handTele, setHandTele] = useState<{ ratio: number; fps: number; pinch: boolean; tracking: boolean }>({ ratio: 0, fps: 0, pinch: false, tracking: false });
  const lastTeleAt = useRef(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const engine = useRef<Engine | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sel = useRef({ mode, shape, color });
  sel.current = { mode, shape, color };

  useEffect(() => {
    document.getElementById("boot-fallback")?.remove();
    detectDeviceCapabilities().then((cap) => {
      setCapability(cap);
      // AR placement in this app is built on hit-test anchoring, and the
      // engine REQUIRES it at session start (requiredFeatures: ["hit-test"]).
      // Offering "Start WebXR AR" on immersive-ar-without-hit-test devices
      // promised a session that could only reject — gate the AR UI on both,
      // matching the capability detector's own backend policy (round 3).
      setXrOk(cap.immersiveArSupported && cap.hitTestSupported);
    }).catch(() => setXrOk(false));
    return () => streamRef.current?.getTracks().forEach((t) => t.stop());
  }, []);

  useEffect(() => {
    if (stage !== "build" || !canvasRef.current) return;
    let e: ReturnType<typeof createEngine>;
    try { e = createEngine({
      canvas: canvasRef.current,
      getMode: () => sel.current.mode,
      getShape: () => sel.current.shape,
      getColor: () => sel.current.color,
      onChange: setInfo,
      onHint: setHint,
      onHandStatus: (status) => setDebouncedHandStatus(status),
      onXRStateChange: ({ active, rawCamera, pending }) => {
        // While raw-camera support is still being probed, hands read nothing (never stale video).
        setRawPending(!!pending);
        dispatchCamera(active ? { type: "XR_STARTED", rawCamera } : { type: "XR_ENDED" }, !!pending);
      },
      // P0 fix: raw failure is no longer a no-op. The engine calls this
      // when the host reports a second raw stall / no-frames; the host
      // then exits XR and reopens the DOM rear camera (anchor kept).
      onRawCameraFailed: () => { autoExitXRForHands(); },
      onDepthStatus: (on, meters) => setDepth((d)=> d.on===on && d.meters===meters ? d : {on, meters}),
    }); } catch (err) { setToast("3D engine failed to start — WebGL unavailable on this device"); setHint(String((err as Error)?.message ?? err)); return; }
    engine.current = e;
    return () => { e.dispose(); engine.current = null; };
  }, [stage]);

  useEffect(() => {
    if (stage === "build" && videoRef.current && streamRef.current) {
      // Never reassign srcObject to the stream the element already holds:
      // on Android Chrome that restarts capture and can wedge the video on a
      // frozen/black frame (same fix as HandSystemRuntime, commit e1a5af4).
      if (videoRef.current.srcObject !== streamRef.current) {
        videoRef.current.srcObject = streamRef.current;
      }
      videoRef.current.play().catch(() => {});
    }
  }, [stage, camOk]);

  // FIX 2: Track ended/mute listeners — 700ms debounce, re-verify before restore.
  // - document.hidden → return (visibilitychange handler sambhalega)
  // - camState.xr → return (XR owns camera, no duplicate getUserMedia)
  // - unmute → pending timer cancel
  // Old listeners are removed when stream changes to avoid duplicates.
  const trackListenersRef = useRef<Map<MediaStreamTrack, { onended: () => void; onmute: () => void; onunmute: () => void }>>(new Map());
  const trackRestoreTimer = useRef<number | null>(null);
  function attachTrackListeners(s: MediaStream) {
    // Remove old listeners first
    trackListenersRef.current.forEach((handlers, track) => {
      track.removeEventListener("ended", handlers.onended);
      track.removeEventListener("mute", handlers.onmute);
      track.removeEventListener("unmute", handlers.onunmute);
    });
    trackListenersRef.current.clear();
    if (trackRestoreTimer.current) {
      clearTimeout(trackRestoreTimer.current);
      trackRestoreTimer.current = null;
    }
    // Debounced restore: re-verify all conditions after 700ms
    const scheduleRestore = (track: MediaStreamTrack, reason: string) => {
      if (document.hidden) return; // visibilitychange handler will handle
      if (camState.current.xr) return; // XR owns camera
      if (xrStarting.current) return; // AR starting — don't open duplicate getUserMedia
      if (trackRestoreTimer.current) clearTimeout(trackRestoreTimer.current);
      trackRestoreTimer.current = window.setTimeout(() => {
        trackRestoreTimer.current = null;
        // FIX: Only restore if this track is STILL the current video track.
        // Old track's timer must not trigger restore after stream changed.
        const currentTrack = streamRef.current?.getVideoTracks()[0];
        if (currentTrack !== track) return;
        if (xrStarting.current) return; // AR started during debounce
        // Re-verify: track still bad, no XR, hands wanted, document visible
        const stillBad = track.readyState === "ended" || track.muted;
        if (stillBad && !camState.current.xr && camState.current.handsWanted && !document.hidden) {
          void restoreVideoPipeline(reason);
        }
      }, 700);
    };
    // Attach to new stream's video tracks
    s.getVideoTracks().forEach((track) => {
      const onended = () => scheduleRestore(track, "track-ended");
      const onmute = () => scheduleRestore(track, "track-muted");
      const onunmute = () => {
        // Track recovered on its own — cancel pending restore
        if (trackRestoreTimer.current) {
          clearTimeout(trackRestoreTimer.current);
          trackRestoreTimer.current = null;
        }
      };
      track.addEventListener("ended", onended);
      track.addEventListener("mute", onmute);
      track.addEventListener("unmute", onunmute);
      trackListenersRef.current.set(track, { onended, onmute, onunmute });
    });
  }

  // FIX: Clear pending track-restore timer on unmount.
  useEffect(() => {
    return () => {
      if (trackRestoreTimer.current) {
        clearTimeout(trackRestoreTimer.current);
        trackRestoreTimer.current = null;
      }
    };
  }, []);

  // FIX 1: visibilitychange — pause hand tracking when tab hidden, restore when visible.
  // XR active → do nothing (XR session owns the camera).
  useEffect(() => {
    const onVis = () => {
      // FIX: XR active ho to kuch mat karo — na pause, na restore.
      if (camState.current.xr) return;
      if (document.hidden) {
        // Tab hidden: pause hand tracking to stop frame processing
        handRuntime.current?.setFrameSource("none");
      } else {
        // Tab visible: restore camera pipeline if hands wanted and XR not active
        if (camState.current.handsWanted) {
          void restoreVideoPipeline("restore");
        }
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Preview frame watchdog: HandSystemRuntime only watches the camera while
  // hand tracking is TRACKING. With hands off (or the runtime down) a frozen
  // <video> would otherwise stay frozen forever — nothing detected it.
  // Watches the video clock; on a >2.5s freeze it recovers through the same
  // guards as the track listeners (never while hidden / XR / AR-starting).
  const previewTracker = useRef(new FrameProgressTracker(2500));
  useEffect(() => {
    if (stage !== "build") return;
    const tracker = previewTracker.current;
    tracker.reset(performance.now());
    let failToastShown = false;
    const id = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || !streamRef.current || document.hidden) return;
      if (camState.current.xr || xrStarting.current) return;
      if (handRuntime.current?.getSystem() === "TRACKING") return; // runtime watchdog owns it
      if (v.readyState < 2) return;
      if (!tracker.observe(performance.now(), v.currentTime)) { failToastShown = false; return; }
      if (v.paused) { void v.play().catch(() => {}); return; }
      // Frames frozen while "playing": reopen the stream — via the runtime
      // restore path when a runtime exists, otherwise directly.
      if (handRuntime.current) { void restoreVideoPipeline("stalled"); return; }
      const old = streamRef.current;
      old?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
      void acquireRearStream().then((s) => {
        streamRef.current = s;
        setCamOk(true);
        attachTrackListeners(s);
        if (videoRef.current && videoRef.current.srcObject !== s) {
          videoRef.current.srcObject = s;
          void videoRef.current.play().catch(() => {});
        }
      }).catch(() => {
        if (!failToastShown) { failToastShown = true; setToast("Camera unavailable — retrying. Touch building still works."); }
      });
    }, 1000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);

  /** Debug helper: log getUserMedia calls only when ?debug=cam is in URL. */
  function debugCamLog(...args: unknown[]) {
    if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("debug") === "cam") {
      console.log(`[cam ${new Date().toISOString()}]`, ...args);
    }
  }

  /** Open the rear camera without touching app stage (used for silent recovery). */
  async function acquireRearStream(): Promise<MediaStream> {
    // P0 single-getUserMedia guard: reuse an in-flight request.
    if (gumInFlight.current) {
      debugCamLog("acquireRearStream: getUserMedia already in flight — reusing in-flight request");
      return gumInFlight.current;
    }
    const p = (async (): Promise<MediaStream> => {
      gumAttempts.current++;
      debugCamLog("acquireRearStream: requesting getUserMedia", "attempt", gumAttempts.current);
      const tries: MediaTrackConstraints[] = [
        { facingMode: { exact: "environment" }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } },
        { facingMode: { ideal: "environment" }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30, max: 30 } },
      ];
      let last: unknown = null;
      let rearRejected = false;
      for (const video of tries) {
        try {
          const s = await navigator.mediaDevices.getUserMedia({ video, audio: false });
          debugCamLog("acquireRearStream: got stream", s.id);
          // P1: log WHY a stream is rejected, don't just stop it silently.
          const check = await checkEnvironmentStream(s);
          if (check.ok) return s;
          rearRejected = true;
          lastRearRejectReason.current = check.reason;
          debugCamLog("acquireRearStream: rear-camera check failed", check.reason);
          s.getTracks().forEach((t) => t.stop());
        } catch (e) {
          last = e;
          // P1: permission denial must not hide behind "Camera unavailable".
          if ((e as Error)?.name === "NotAllowedError") lastRearRejectReason.current = "permission-denied";
          debugCamLog("acquireRearStream: failed", e);
        }
      }
      // ChatGPT P0-gap fix: a stream that was opened but rejected by the
      // rear-camera check must surface as a rear-camera error, not as a
      // generic "unavailable" — otherwise allowCamera's caller cannot tell
      // a wrong camera from a missing camera.
      if (rearRejected) throw new Error("Rear camera required — the opened camera is not the environment camera. BlockAR never uses the front camera.");
      throw last instanceof Error ? last : new Error("Rear camera unavailable");
    })();
    gumInFlight.current = p;
    try { return await p; } finally { if (gumInFlight.current === p) gumInFlight.current = null; }
  }

  const recoveringCamera = useRef(false);
  const restoreQueued = useRef<string | null>(null);
  /** Bumped whenever camera ownership moves away from the DOM camera; in-flight restores abort. */
  const camEpoch = useRef(0);
  /** True while AR session is starting (both attempts). Blocks restoreVideoPipeline to avoid duplicate getUserMedia. */
  const xrStarting = useRef(false);
  const autoExitingXR = useRef(false);
  const rawWatchdog = useRef(new RawFrameWatchdog(2500));
  const rawStalls = useRef(0);
  // P0 fix (completed after ChatGPT review): single getUserMedia guard.
  // acquireRearStream() is the ONLY place in BlockAR.tsx that calls
  // the camera API directly. restoreVideoPipeline, allowCamera
  // and the enterXR retry all route through it; a second parallel
  // getUserMedia on Android can wedge the first, so while one request is
  // in flight, later callers reuse that same promise instead of opening
  // a second stream. allowCamera() previously had its own direct
  // getUserMedia calls that bypassed this guard — that path is removed.
  // (HandSystemRuntime.startMediaPipe has its own getUserMedia, but only
  // for the standalone /hand-lab entry when no external stream is passed;
  // the BlockAR main flow always passes it a live stream from
  // allowCamera(), so it never opens a competing stream there.)
  const gumInFlight = useRef<Promise<MediaStream> | null>(null);
  const gumAttempts = useRef(0);
  // P0 fix: visible handoff state. The user previously saw only a frozen
  // camera while the XR→DOM handoff was running; this toast is set before
  // the handoff starts and cleared by the restore success toast.
  const [handoffMsg, setHandoffMsg] = useState<string | null>(null);
  const rawHandoffToasted = useRef(false);
  // Last rear-camera rejection reason, for the restore failure toast.
  const lastRearRejectReason = useRef<string | null>(null);
  // ?debug=cam: show the camera diagnostics overlay automatically. Without
  // it, behaviour is unchanged (overlay is not rendered at all).
  const showCamDebug = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("debug") === "cam";

  /**
   * Restore the rear DOM camera → MediaPipe pipeline (after XR ends or the stream stalls).
   * Only the camera/hand pipeline is touched; renderer, world and UI keep running.
   */
  async function restoreVideoPipeline(reason: string) {
    const rt = handRuntime.current;
    if (!rt || camState.current.xr) return;
    if (xrStarting.current) return; // AR starting — don't open duplicate getUserMedia
    if (recoveringCamera.current) { restoreQueued.current = reason; return; }
    recoveringCamera.current = true;
    const epoch = camEpoch.current;
    const stale = () => camState.current.xr || !camState.current.handsWanted && reason !== "xr-failed" || handRuntime.current !== rt || camEpoch.current !== epoch;
    try {
      let s = streamRef.current;
      if (needsFreshStream(reason, s?.getVideoTracks()[0])) {
        // Old stream may be muted/black after AR held the camera: always reopen.
        rt.setFrameSource("none");
        s?.getTracks().forEach((t) => t.stop());
        if (streamRef.current === s) streamRef.current = null;
        s = null;
        // P0 adaptive XR-release wait: keep the 350 ms first attempt (fast
        // phones release quickly), then back off 500/1000/1500/2000 ms.
        // Do NOT increase the fixed wait blindly — that would slow every
        // XR exit on phones that release fast. Attempt + last reason are
        // logged so a phone test can tell XR-release from getUserMedia
        // failure instead of seeing one generic "unavailable".
        const restoreStarted = performance.now();
        if (reason === "xr-ended") await sleep(350); // let Android release the camera from the AR session
        for (let i = 0; i < 4 && !s; i++) {
          if (stale()) return;
          try { s = await acquireRearStream(); } catch (e) { debugCamLog("restoreVideoPipeline: attempt", i + 1, "failed after", Math.round(performance.now() - restoreStarted), "ms", "rearReason", lastRearRejectReason.current, e); await sleep(500 * (i + 1)); }
          if (stale()) { s?.getTracks().forEach((t) => t.stop()); return; }
        }
        if (s) debugCamLog("restoreVideoPipeline: restored after", Math.round(performance.now() - restoreStarted), "ms");
      }
      if (!s) {
        // P1: surface the rejection reason instead of only "unavailable".
        const reasonText = lastRearRejectReason.current === "permission-denied"
          ? "Camera permission denied — Chrome site settings me camera Allow karo, phir dobara try karo."
          : lastRearRejectReason.current
            ? `Camera unavailable (rear check: ${lastRearRejectReason.current}) — retrying. Touch building still works.`
            : "Camera unavailable — retrying. Touch building still works.";
        setToast(reasonText);
        rt.setFrameSource("none");
        dispatchCamera({ type: "CAMERA_LOST" });
        // Never give up permanently: try again shortly.
        setTimeout(() => {
          if (handRuntime.current === rt && camState.current.handsWanted && !camState.current.xr) void restoreVideoPipeline("retry");
        }, 4000);
        return;
      }
      streamRef.current = s;
      setCamOk(true);
      attachTrackListeners(s);
      if (videoRef.current && videoRef.current.srcObject !== s) {
        videoRef.current.srcObject = s;
        void videoRef.current.play().catch(() => {});
      }
      rt.setFrameSource("video", s);
      dispatchCamera({ type: "CAMERA_RESTORED" });
      setHandoffMsg(null);
      setToast(reason === "xr-ended" ? "Rear-camera hand mode on · pinch to build" : "Camera restored — hand control resumed");
    } finally {
      recoveringCamera.current = false;
      const q = restoreQueued.current;
      restoreQueued.current = null;
      // FIX: Normalize queued reason to "restore" (except special "xr-failed").
      // Prevents a stale "stalled" from closing a good running stream after first restore.
      const nextReason = q === "xr-failed" ? q : "restore";
      if (q && handRuntime.current && !camState.current.xr && camState.current.handsWanted) void restoreVideoPipeline(nextReason);
    }
  }

  /** AR is on but can't feed hands: leave AR (anchor kept) and return to rear-camera hand mode. */
  function autoExitXRForHands() {
    const e = engine.current;
    if (!e || autoExitingXR.current) return;
    autoExitingXR.current = true;
    // P0 visible handoff state: previously the user saw only a frozen
    // camera while this ran. Show the switch explicitly.
    setHandoffMsg("AR se rear-camera hand mode me ja raha hai…");
    setToast("This phone can't share the AR camera — switching to rear-camera hand mode. Your build stays anchored.");
    deviceTelemetry.log("xr_handoff_auto_exit", { owner: camState.current.owner, frameSource: frameSourceFor(camState.current) });
    handRuntime.current?.setFrameSource("none");
    e.handLost();
    // ChatGPT P0-gap fix: do NOT clear the handoff banner after a short
    // delay regardless of recovery. The banner stays visible until camera
    // recovery reaches a terminal state: restoreVideoPipeline() clears it
    // on success (CAMERA_RESTORED), and its failure toast explains the
    // reason while recovery retries. Clearing it after 300 ms made a
    // still-broken handoff look finished. Only the in-progress flag is
    // reset here, so a second auto-exit cannot stack on the first.
    void e.stopXR(true).finally(() => { autoExitingXR.current = false; });
  }

  /** Single place where camera ownership changes and the hand frame source follows. */
  function dispatchCamera(ev: CameraEvent, quiet = false) {
    const prev = camState.current;
    const next = cameraReducer(prev, ev);
    camState.current = next;
    setCamOwner(next);
    // Terminal superseding states only: a fresh XR session, or hands
    // turned off, abandons any in-progress DOM-camera handoff, so its
    // banner may clear. XR_ENDED does NOT clear it here — restore
    // success/failure owns that state (see autoExitXRForHands).
    if (ev.type === "XR_STARTED" || ev.type === "HANDS_OFF") setHandoffMsg(null);
    if (ev.type === "XR_STARTED" || ev.type === "HANDS_OFF") camEpoch.current++;
    if (ev.type === "XR_STARTED" && ev.rawCamera) { rawStalls.current = 0; rawHandoffToasted.current = false; rawWatchdog.current.reset(performance.now()); }
    const rt = handRuntime.current;
    const e = engine.current;
    const src = frameSourceFor(next);
    if (src === "xr" && rt) {
      e?.setXRCameraSink({
        want: (now) => rt.wantsExternalFrame(now),
        push: (px, w, h, now) => { if (rt.submitPixels(px, w, h, now)) rawWatchdog.current.fed(now); },
      });
    } else {
      e?.setXRCameraSink(null);
    }
    if (rt) {
      if (src === "xr") rt.setFrameSource("xr");
      else if (src === "none") rt.setFrameSource("none");
      else if (src === "video" && rt.getFrameSource() !== "video") void restoreVideoPipeline(ev.type === "XR_ENDED" ? "xr-ended" : "restore");
    }

    const probing = quiet || e?.rawCameraState() === "pending";
    if (rt && xrHandoffAction(next, probing) === "exit-xr-for-hands") { autoExitXRForHands(); return; }

    if (ev.type === "XR_STARTED" && next.handsWanted && !quiet && next.rawCamera) {
      setToast("AR on · hand control uses the AR camera");
    }
  }

  // Raw-camera watchdog: XR frames stopped while the hand pipeline wanted them.
  useEffect(() => {
    if (stage !== "build") return;
    const id = window.setInterval(() => {
      const s = camState.current, rt = handRuntime.current;
      if (s.owner !== "CAMERA_XR_RAW_CAMERA" || !s.handsWanted || !rt) return;
      const now = performance.now();
      if (!rawWatchdog.current.check(now, rt.wantsExternalFrame(now))) return;
      rawWatchdog.current.reset(now);
      rawStalls.current++;
      if (rawStalls.current < 2) { rt.setFrameSource("xr"); return; } // first: reset the frame gate
      // P0 fix: second stall now actually hands off. Previously
      // markRawCameraFailed() was a no-op, so this line did nothing and
      // hands sat dead in AR. Now the engine delegates to the host's
      // onRawCameraFailed → autoExitXRForHands → DOM rear camera.
      if (!rawHandoffToasted.current) {
        rawHandoffToasted.current = true;
        setHandoffMsg("AR camera se haath nahi mil raha — rear-camera mode me ja raha hai…");
        setToast("AR camera se haath nahi mil raha — rear-camera mode me ja raha hai…");
        deviceTelemetry.log("raw_camera_failed_handoff", { stalls: rawStalls.current });
      }
      engine.current?.markRawCameraFailed(); // second: give up on raw camera → automatic handoff
    }, 500);
    return () => window.clearInterval(id);
  }, [stage]);

  async function allowCamera(): Promise<MediaStream | null> {
    setCamErr(null);
    debugCamLog("allowCamera: requesting getUserMedia");
    try {
      // Exactly ONE camera stream may exist. A healthy stream that the
      // preview is already showing is reused as-is (re-opening would leak
      // the old stream's tracks and can make Android refuse the second
      // getUserMedia call); a dead/muted leftover is stopped BEFORE a fresh
      // stream is requested, mirroring restoreVideoPipeline.
      const prevStream = streamRef.current;
      const prevTrack = prevStream?.getVideoTracks()[0];
      if (prevStream && prevTrack?.readyState === "live" && !prevTrack.muted && videoRef.current?.srcObject === prevStream) {
        debugCamLog("allowCamera: reusing healthy stream", prevStream.id);
        setCamOk(true);
        setStage("build");
        return prevStream;
      }
      if (prevStream) {
        prevStream.getTracks().forEach((t) => t.stop());
        if (streamRef.current === prevStream) streamRef.current = null;
      }
      // ChatGPT P0-gap fix: route through acquireRearStream(), the sole
      // guarded getUserMedia caller in this file. That reuses an in-flight
      // request if a restore is already opening a stream, runs both
      // facingMode tries, and already performs the rear-camera check —
      // so no direct getUserMedia call and no duplicate rear check here.
      // BlockAR is rear-camera only: acquireRearStream never silently
      // falls back to an arbitrary/front camera.
      const s: MediaStream = await acquireRearStream();
      debugCamLog("allowCamera: got stream via acquireRearStream", s.id);
      streamRef.current = s;
      setCamOk(true);
      attachTrackListeners(s);
      if (videoRef.current) {
        videoRef.current.srcObject = s;
        await videoRef.current.play().catch(() => {});
      }
      deviceTelemetry.log("fallback_selected", { mode: "rear_camera_video" });
      // Do not fake a surface-scan delay in the camera fallback. Real room
      // tracking is provided only by WebXR hit-test/anchors; the fallback is
      // explicitly a live rear-camera + optical hand mode.
      setStage("build");
      setToast("Rear camera ready · tap Start WebXR AR for room tracking");
      return s;
    } catch (err: any) {
      // P1: keep a specific rear-camera message instead of collapsing it
      // into a generic "unavailable" message.
      const errMsg = err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError"
        ? "Camera permission denied. Allow camera in browser settings."
        : typeof err?.message === "string" && err.message.startsWith("Rear camera required")
          ? err.message
          : "Rear camera unavailable. Please check device permissions.";
      setCamErr(errMsg);
      setToast(errMsg);
      throw new Error(errMsg);
    }
  }

  async function enterXR() {
    if (!engine.current || !overlayRef.current) return;
    xrStarting.current = true;
    // Bridge Task #3: clean switch — stop Hand Cam runtime + DOM camera
    // stream BEFORE WebXR claims the camera (no camera-lock conflict).
    if (stopHands.current) { stopHands.current(); stopHands.current = null; }
    setHand("off"); setHandSeen(false); setHandError(null);
    framingHintRef.current = false; setFramingHint(false);
    dispatchCamera({ type: "HANDS_OFF" });
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null; setCamOk(false);
    try {
      await engine.current.startXR(overlayRef.current);
      if (!autoExitingXR.current && engine.current?.isXR()) setToast("AR on — choose a surface, then pinch to build");
    } catch (err) {
      setToast((err as Error).message || "AR could not start");
      xrStarting.current = false;
      // Restore rear-camera preview so the screen never stays black.
      void acquireRearStream().then((s) => {
        streamRef.current = s; setCamOk(true); attachTrackListeners(s);
        if (videoRef.current) { videoRef.current.srcObject = s; void videoRef.current.play().catch(() => {}); }
      }).catch(() => {});
    } finally {
      xrStarting.current = false;
    }
  }
  const toggleHandsRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => { engine.current?.setScale(1); }, [size, stage]);
  useEffect(() => () => stopHands.current?.(), []);

  // One overall deadline per hand-start attempt. Per-step timeouts stack
  // (≈69 s worst case in XR mode) and none of them covers code that runs
  // outside a try/catch — this deadline guarantees startup ALWAYS reaches a
  // terminal state (TRACKING or a retryable ERROR) instead of sitting at
  // STARTING with the hand button disabled.
  const HAND_START_DEADLINE_MS = 75000;
  const handAttempt = useRef(0);

  async function toggleHands() {
    if (hand === "starting" || hand === "initializing") return;

    if (hand === "on") {
      stopHands.current?.();
      stopHands.current = null;
      setHand("off");
      setHandSeen(false);
      framingHintRef.current = false;
      setFramingHint(false);
      setHandError(null);
      clearHandCanvas();
      dispatchCamera({ type: "HANDS_OFF" });
      if (engine.current?.isXR()) {
        engine.current.setHandTrackingEnabled(false);
      }
      setDebouncedHandStatus("lost");
      setToast("Hand tracking turned off");
      return;
    }

    // A previous runtime may have errored on its own (worker cooldown, frame
    // watchdog): dispose it first — never stack two runtimes on one canvas.
    if (stopHands.current) { stopHands.current(); stopHands.current = null; }

    const attempt = ++handAttempt.current;
    const stillCurrent = () => handAttempt.current === attempt;
    setHand("starting");
    setHandError(null);
    deviceTelemetry.log("hand_start_begin");
    const deadline = startStartupDeadline(HAND_START_DEADLINE_MS, () => {
      if (!stillCurrent()) return;
      if (handRef.current !== "starting" && handRef.current !== "initializing") return;
      handAttempt.current++; // invalidate the still-running attempt body
      deviceTelemetry.log("hand_start_timeout");
      stopHands.current?.(); stopHands.current = null;
      const reason = "Hand startup timed out — dobara Hand dabao";
      setHand("error");
      setHandError(reason);
      setDebouncedHandStatus("lost");
      setToast(`Error: ${reason}`);
    });
    const e0 = engine.current;

    try {
    // Primary: WebXR — only when the session really exposes native hand joints (headsets).
    if (e0?.isXR() && e0.xrHandCount() > 0) {
      setBackendType("WEBXR HANDS");
      setHand("initializing");
      e0.setHandTrackingEnabled(true);
      setHand("on");
      setGuide(false);
      setToast("Backend: WEBXR HANDS active · pinch to build");
      deadline.cancel();
      deviceTelemetry.log("hand_start_tracking", { backend: "webxr" });
      return;
    }

    // Phones: WebXR AR exposes no hand joints, so MediaPipe reads the camera.
    // With Raw Camera Access the AR session keeps running and feeds the hand
    // worker. Without it, AR and a second camera stream can't coexist on phones,
    // so leave AR first (anchored construction root keeps its pose) and then
    // open the rear DOM camera — never a stale/black stream opened during AR.
    setBackendType("MEDIAPIPE FALLBACK");
    const xrRaw = false;
    let leftXR = false;
    if (e0?.isXR()) {
      // Bridge Task #3: clean switch — fully stop the WebXR session BEFORE
      // MediaPipe opens the rear camera (bounded wait, build stays anchored).
      setToast("Switching to rear-camera hand mode (build stays anchored)");
      await Promise.race([
        e0.stopXR(true),
        new Promise<void>((r) => setTimeout(r, 4000)),
      ]);
      if (!stillCurrent()) { deadline.cancel(); return; }
      if (e0.isXR()) {
        throw new Error("AR session band nahi ho raha — AR se bahar aakar Hand dobara dabao");
      }
      leftXR = true;
      deviceTelemetry.log("hand_start_handoff", { kind: "clean-exit" });
    }
      let activeStream = streamRef.current;
      const track = activeStream?.getVideoTracks()[0];
      const streamLive = !leftXR && camOk && !needsFreshStream("restore", track);
      if (xrRaw) {
        activeStream = null; // XR session owns the camera; frames come from Raw Camera Access
      } else if (!streamLive) {
        if (leftXR) { activeStream?.getTracks().forEach((t) => t.stop()); streamRef.current = null; }
        setToast("Requesting camera for hand tracking…");
        // Bounded: a getUserMedia that never answers (camera still wedged by
        // the just-ended AR session) must fail startup, not hang it.
        const camOutcome = await settleWithin(allowCamera().catch(() => null), 15000);
        activeStream = camOutcome.settled ? camOutcome.value : null;
        if (!activeStream) throw new Error("Camera could not be activated");
      }
      if (!activeStream && !xrRaw) throw new Error("Camera could not be activated");
      if (!stillCurrent()) { deadline.cancel(); return; }
      deviceTelemetry.log("hand_start_camera", { frameSource: xrRaw ? "xr" : "video" });
      if (!handCanvas.current) throw new Error("Hand layer not mounted");
      const hv = videoRef.current;
      if (!hv) throw new Error("Rear camera video layer not mounted");

      setHand("initializing");
      hv.muted = true;
      hv.playsInline = true;
      let anyHand = false;
      const rt = new HandSystemRuntime(handCanvas.current, hv, overlayRef.current ?? document.body, (d) => {
        // Pipeline counters → Dev Test Logs (~every 4 s): the ONLY way to
        // tell from a phone screenshot WHICH frame-chain link is broken
        // (frames submitted vs results vs landmarks vs video state).
        const p = d.pipeline;
        if (p && performance.now() - lastStatsLog.current > 4000) {
          lastStatsLog.current = performance.now();
          // P1 (?debug=cam): surface the same counters in the overlay,
          // plus the live pinch ratio/phase, so a phone test can separate
          // "camera frozen" / "worker dropped" / "pinch never crossed".
          // Nearest-block live distance is NOT exposed by the engine, so
          // the overlay shows the engine radius constant instead of a fake.
          diagnosticsStore.update({
            cameraOwner: camState.current.owner,
            frameSource: p.frameSource,
            videoReadyState: p.videoReadyState,
            trackReadyState: streamRef.current?.getVideoTracks()[0]?.readyState ?? "none",
            trackMuted: streamRef.current?.getVideoTracks()[0]?.muted ?? false,
            delegate: p.workerDelegate,
            workerState: p.workerReady ? "ready" : "not-ready",
            framesSubmitted: p.framesSubmitted,
            resultsReceived: p.resultsReceived,
            resultsWithLandmarks: p.resultsWithLandmarks,
            droppedFrames: p.droppedFrames,
            detectErrors: p.detectErrors,
            pinchRatio: Math.max(d.left.ratio, d.right.ratio),
            pinchPhase: d.left.status === "tracking" ? d.left.pinch : d.right.status === "tracking" ? d.right.pinch : "",
            xrActive: camState.current.xr,
          });
          deviceTelemetry.log("hand_pipeline_stats", {
            src: p.frameSource, del: p.workerDelegate, rdy: p.workerReady ? 1 : 0,
            f: p.framesSubmitted, res: p.resultsReceived, lm: p.resultsWithLandmarks,
            drop: p.droppedFrames, de: p.detectErrors, bf: p.bitmapFailures, pf: p.playFailures,
            vid: `${p.videoReadyState}/${p.videoWidth}x${p.videoHeight}${p.videoPaused ? "P" : ""}`,
            lastResMs: p.msSinceLastResult, lastLmMs: p.msSinceLastLandmark,
          });
          // Framing hint (round 3): results are flowing but not one has
          // contained landmarks — the pipeline is provably healthy and the
          // hand is not recognisably in frame (too close/cropped/unlit).
          // Say the fixable thing once per transition instead of leaving
          // an eternal, unactionable "Looking for hand…".
          if (p.framingHint !== framingHintRef.current) {
            framingHintRef.current = p.framingHint;
            setFramingHint(p.framingHint);
            if (p.framingHint) {
              deviceTelemetry.log("hand_framing_hint", { res: p.resultsReceived, lm: p.resultsWithLandmarks });
              setToast("Camera chal rahi hai, lekin haath saaf nahi dikh raha — haath pura frame me, thoda door, roshni me rakho");
            }
          }
        }
        if (performance.now() - lastTeleAt.current > 250) {
          lastTeleAt.current = performance.now();
          setHandTele({
            ratio: Math.max(d.left.ratio, d.right.ratio),
            fps: d.fps,
            pinch: [d.left, d.right].some((h) => h.pinch === "PINCHED" || h.pinch === "PINCHING"),
            tracking: d.left.status === "tracking" || d.right.status === "tracking",
          });
        }
        const l = d.left.status === "tracking" || d.right.status === "tracking";
        anyHand = l;
        setHandSeen(l);
        const grabbing = d.left.grabbing || d.right.grabbing;
        const pinching = [d.left, d.right].some((h) => h.pinch === "PINCHED" || h.pinch === "PINCHING");
        setDebouncedHandStatus(grabbing ? "grabbing" : pinching ? "pinching" : l ? "tracking" : "lost");
        setHandLabels(d.labels);
        // Hand gone → freeze the world construction instead of teleporting it.
        if (!l) { engine.current?.handLost(); setPinch(false); }
        if (d.system === "ERROR" && d.error) { setHand("error"); setHandError(d.error); }
        else if (d.system === "TRACKING" && handRef.current === "error") { setHand("on"); setHandError(null); }
      }, { testCube: false, ...(e0 ? { camera: e0.getCamera() } : {}) });
      // MediaPipe lifted point is already WORLD SPACE. Send it directly;
      // engine converts world -> ConstructionRoot local exactly once.
      rt.onPinchWorld = (_side, world, held) => {
        // In XR the lifted point uses the non-XR camera; XR uses the screen-ray path below.
        const e = engine.current; if (!e || !anyHand || e.isXR()) return;
        e.handSamplePoint(world, held);
        setPinch(held);
      };
      // Screen/ray fallback is reserved for native XR hand input.
      rt.onPinchCursor = (_side, x, y, held) => {
        const e = engine.current; if (!e || !anyHand || !e.isXR()) return;
        const nx = (x / window.innerWidth) * 2 - 1;
        const ny = -(y / window.innerHeight) * 2 + 1;
        e.handSample(nx, ny, held);
        setPinch(held);
      };
      rt.onCameraStalled = () => {
        if (camState.current.xr) return;
        engine.current?.handLost();
        void restoreVideoPipeline("stalled");
      };
      rt.onNoFrames = () => {
        // The worker is alive but XR frames never arrive: hand the camera
        // back through the normal ownership handoff (raw failed → exit XR →
        // rear-camera hand mode) instead of waiting forever in TRACKING.
        // P0 fix: this now actually exits XR (engine delegates to
        // onRawCameraFailed → autoExitXRForHands); previously it was a no-op.
        if (!rawHandoffToasted.current) {
          rawHandoffToasted.current = true;
          setHandoffMsg("AR camera se haath nahi mil raha — rear-camera mode me ja raha hai…");
          deviceTelemetry.log("raw_camera_failed_handoff", { source: "onNoFrames" });
        }
        engine.current?.markRawCameraFailed();
      };
      rt.onOwnerLost = () => {
        engine.current?.handLost();
        setPinch(false);
      };
      handRuntime.current = rt;
      stopHands.current = () => { rt.dispose(); handRuntime.current = null; setHandLabels([]); engine.current?.handLost(); };
      deviceTelemetry.log("hand_start_runtime", { frameSource: xrRaw ? "xr" : "video" });
      await rt.start("mediapipe", xrRaw ? { frameSource: "xr" } : { stream: activeStream! });
      if (!stillCurrent()) {
        // The overall deadline already errored this attempt and disposed
        // the runtime: don't resurrect it into a live hand session.
        if (handRuntime.current === rt) { stopHands.current?.(); stopHands.current = null; }
        deadline.cancel();
        return;
      }
      if (rt.getSystem() !== "TRACKING") throw new Error(rt.getError() || "Hand tracking failed to start");
      dispatchCamera({ type: "HANDS_ON" });
      deadline.cancel();
      deviceTelemetry.log("hand_start_tracking", { backend: "mediapipe" });
      setHand("on");
      setGuide(false);
      setToast(engine.current?.isXR()
        ? "Hand Control on · room tracking still active"
        : "Hand Control on · show your hand to the camera");

    } catch (err: any) {
      deadline.cancel();
      if (!stillCurrent()) return; // the deadline already reported this attempt
      stopHands.current?.(); stopHands.current = null;
      const reason = err?.message || "Hand tracking initialization failed";
      deviceTelemetry.log("hand_start_error", { reason });
      setHand("error");
      setHandError(reason);
      setDebouncedHandStatus("lost");
      setToast(`Error: ${reason}`);
    }
  }
  toggleHandsRef.current = toggleHands;
  const handRef = useRef(hand);
  handRef.current = hand;
  function clearHandCanvas() { /* 3D hand layer clears itself on stop */ }

  async function runAI(preset?: string) {
    const prompt = (preset ?? aiText).trim();
    if (!prompt || aiBusy) return;
    setAiBusy(true);
    try {
      await new Promise((r) => setTimeout(r, 600)); // ✨ Generating...
      const q = prompt.toLowerCase();
      if (q.includes("clear")) { engine.current?.clear(); co()?.clear(); syncTrack(); setToast("World cleared"); setAiOpen(false); setAiText(""); setAiBusy(false); return; }
      const B: any[] = []; const add = (x:number,y:number,z:number,shape:any="cube",color="#2f8cff") => B.push({x,y:Math.max(0,y),z,shape,color});
      if (q.includes("castle") || q.includes("royal")) {
        for (let x=-4;x<=4;x++) for (let z=-4;z<=4;z++) if (Math.abs(x)===4||Math.abs(z)===4) for(let y=0;y<4;y++) add(x,y,z,"cube","#b8c2cc");
        [[-4,-4],[4,-4],[-4,4],[4,4]].forEach(([x=0,z=0])=>{ for(let y=0;y<7;y++) add(x,y,z,"cylinder","#3ee8ff"); add(x,7,z,"pyramid","#ff4fb8"); });
        for(let x=-4;x<=4;x++){ add(x,4,-4,"slab","#c04dff"); add(x,4,4,"slab","#c04dff"); }
        co()?.loadGrid(DEMO, true); setLoop(true); syncTrack();
      } else if (q.includes("coaster") || q.includes("park") || q.includes("mega")) {
        for(let i=0;i<10;i++){ add(-8+i*2,0,8,"sphere","#3ee8ff"); add(-8+i*2,1,8,"cylinder","#8a5a2b"); }
        co()?.loadGrid(DEMO, true); setLoop(true); syncTrack();
      } else { // house with garden (default)
        for (let x=-3;x<=3;x++) for (let z=-2;z<=2;z++) if (Math.abs(x)===3||Math.abs(z)===2) for(let y=0;y<3;y++) add(x,y,z,"cube","#ff8a2b");
        for(let x=-4;x<=4;x++) for(let z=-3;z<=3;z++) add(x,3,z,"pyramid","#ff4fb8");
        add(0,0,2,"cube","#2f8cff"); add(0,1,2,"cube","#2f8cff");
        [[-6,4],[6,4],[-6,-4],[6,-4]].forEach(([x=0,z=0])=>{ add(x,0,z,"cylinder","#8a5a2b"); add(x,1,z,"sphere","#22c55e"); add(x,2,z,"sphere","#22c55e"); });
        for(let x=-6;x<=6;x++) add(x,0,6,"slab","#22c55e");
      }
      if (B.length) engine.current?.addMany(B);
      setToast(`✨ Built ${B.length} blocks — press Ride when ready`);
      setAiOpen(false); setAiText("");
    } catch (err) { setToast((err as Error).message || "AI build failed"); }
    setAiBusy(false);
  }

  const co = () => engine.current?.coaster;
  const syncTrack = () => setTrackN(co()?.count() ?? 0);
  useEffect(() => {
    if (!riding) return;
    const id = setInterval(() => setSpeed(co()?.speedKmh() ?? 0), 200);
    return () => clearInterval(id);
  }, [riding]);
  useEffect(() => {
    if (stage !== "build" || !canvasRef.current) return;
    const c = canvasRef.current; const f = () => setTimeout(syncTrack, 0);
    c.addEventListener("pointerup", f); return () => c.removeEventListener("pointerup", f);
  }, [stage]);
  useEffect(() => { co()?.setLoop(loop); }, [loop, stage]);
  function ride() {
    const c = co(); if (!c) return;
    if (riding) { c.stop(); engine.current?.setPOV(false); setRiding(false); return; }
    if (!c.start()) return setToast("🎢 Pehle Track tool se track banao — phir Ride dabao");
    engine.current?.setPOV(pov); setRiding(true); setGuide(false);
  }
  function togglePov() { const n = !pov; setPov(n); if (riding) { engine.current?.setPOV(n); } }

  const slotKey = (n:number) => `${SAVE_KEY}:slot${n}`;
  const save = () => setSaveOpen(true);
  // Anchor-relative spatial DB: ConstructionRoot-relative meters (x,y,z,yaw), 1:1 on re-anchor.
  const worldSnapshot = () => { const V=0.1; const tr=co()?.serialize(); return { v:2, space:"construction-root-meters", blocks:(engine.current?.serialize()??[]).map((b:any)=>({x:b.x*V,y:Math.max(0,b.y*V),z:b.z*V,yaw:0,shape:b.shape,color:b.color})), track: tr?{loop:tr.loop, pts:(tr.pts??[]).map((q:any)=>({x:q.x,y:Math.max(0,q.y),z:q.z,yaw:0})), segments:(tr.segments??[]).map((seg:any)=>seg.map((q:any)=>({x:q.x,y:Math.max(0,q.y),z:q.z,yaw:0})))}:undefined, car:{x:carRef.current.x*V,y:0,z:carRef.current.z*V,yaw:carRef.current.angle}, at:Date.now() }; };
  const applySnapshot = (d:any) => { const V=0.1; const blocks=(d.blocks??[]).map((b:any)=> d.v===2?{x:Math.round(b.x/V),y:Math.max(0,Math.round(b.y/V)),z:Math.round(b.z/V),shape:b.shape,color:b.color}:b); engine.current?.load(blocks); if(d.track){ co()?.load(d.track); setLoop(!!d.track.loop); } if(d.v===2 && d.car){ carRef.current={...carRef.current,x:d.car.x/V,z:d.car.z/V,angle:d.car.yaw??0,speed:0}; setCar({x:d.car.x/V,z:d.car.z/V,angle:d.car.yaw??0,speed:0,damage:carRef.current.damage}); } syncTrack(); };
  const saveToSlot = (n:number) => { try { const snap=JSON.stringify(worldSnapshot()); localStorage.setItem(slotKey(n), snap); localStorage.setItem(SAVE_KEY, snap); setSavedMsg(true); setToast("✅ Game Saved!"); } catch { setToast("Save failed — storage unavailable"); } };
  const loadSlot = (n:number) => { let raw:string|null=null; try{ raw=localStorage.getItem(slotKey(n)); }catch{ return setToast("Storage unavailable"); } if(!raw) return setToast(`Slot ${n} empty`); let d:any; try{ d=JSON.parse(raw); }catch{ return setToast("Saved world is corrupted"); } applySnapshot(d); setSaveOpen(false); setToast(`Slot ${n} loaded`); };
  const deleteSlot = (n:number) => { try{ localStorage.removeItem(slotKey(n)); setToast(`Slot ${n} deleted`); }catch{ setToast("Storage unavailable"); } };
  const load = () => {
    let raw: string | null = null; try { raw = localStorage.getItem(SAVE_KEY); } catch { return setToast("Storage unavailable"); }
    if (!raw) return setToast("No saved world yet");
    let d: any; try { d = JSON.parse(raw); } catch { return setToast("Saved world is corrupted"); }
    if (Array.isArray(d)) engine.current?.load(d); else applySnapshot(d);
    setToast("World loaded");
  };

  useEffect(() => {
    if (!drive) return;
    const id = setInterval(() => {
      const c = carRef.current;
      if (c.gas) c.speed = Math.min(28, c.speed + 0.7);
      if (c.brake) c.speed = Math.max(-8, c.speed - 1.1);
      if (!c.gas && !c.brake) c.speed *= 0.96;
      c.angle += c.steer * 0.045 * Math.sign(c.speed || 1);
      const nx = c.x + Math.sin(c.angle) * c.speed * 0.06;
      const nz = c.z + Math.cos(c.angle) * c.speed * 0.06;
      const hit = (engine.current?.serialize() ?? []).some((b:any) => Math.abs(b.x-nx)<1 && Math.abs(b.z-nz)<1 && b.y<2);
      if (hit && Math.abs(c.speed) > 3) { c.damage = Math.min(100, c.damage + 4); c.speed *= -0.3; }
      else { c.x = Math.max(-14, Math.min(14, nx)); c.z = Math.max(-14, Math.min(14, nz)); }
      setCar({ x:c.x, z:c.z, angle:c.angle, speed:Math.round(Math.abs(c.speed)*3.6), damage:c.damage });
    }, 50);
    return () => clearInterval(id);
  }, [drive]);

  const activeMode = MODES.find((m) => m.id === mode)!;

  if (stage === "welcome" || stage === "permission") {
    return (
      <main className="relative flex min-h-dvh flex-col items-center justify-center overflow-hidden bg-background px-6 text-center">
        <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_50%_30%,var(--glow),transparent_60%)]" />
        {stage === "welcome" ? (
          <div className="relative flex w-full max-w-sm flex-col items-center">
            <style>{`@keyframes blockar-spin{from{transform:rotateX(-18deg) rotateY(0)}to{transform:rotateX(-18deg) rotateY(360deg)}}`}</style>
            <div aria-hidden className="relative mb-2 h-36 w-56" style={{perspective:600}}>
              <div className="absolute inset-0" style={{transformStyle:"preserve-3d",animation:"blockar-spin 14s linear infinite"}}>
                {["#3ee8ff","#c04dff","#ff4fb8","#ff8a2b"].map((c,i)=>(<div key={c} className="absolute left-1/2 top-1/2 h-14 w-14 rounded-lg opacity-90" style={{background:c,transform:`translate(-50%,-50%) rotateY(${i*90}deg) translateZ(70px)`}} />))}
                <div className="absolute left-1/2 top-1/2 h-20 w-20 -translate-x-1/2 -translate-y-1/2 rounded-full border-4 border-dashed border-brand-cyan/80" />
                <div className="absolute left-1/2 top-[8%] h-10 w-10 -translate-x-1/2 rotate-45 rounded-md bg-gradient-to-br from-brand-cyan to-brand-pink" />
              </div>
            </div>
            <h1 className="font-display text-5xl font-bold tracking-tight">Block<span className="text-brand-cyan">AR</span> Studio</h1>
            <p className="mt-2 text-foreground/80">Voxel castle + coaster in your real room.</p>
            <div className="mt-7 flex w-full flex-col gap-2.5">
              <button onClick={() => setStage("permission")} className="w-full rounded-2xl bg-primary py-4 font-display text-lg font-semibold text-primary-foreground shadow-[0_0_30px_var(--glow)] active:scale-[.98]">▶ Start AR</button>
              <button onClick={() => setStage("build")} className="w-full rounded-2xl border border-border bg-card/80 py-3.5 font-semibold active:scale-[.98]">🎮 Play Simulator</button>
              <div className="flex gap-2.5">
                <button onClick={() => setMenuPanel(menuPanel==="settings"?null:"settings")} className="flex-1 rounded-2xl border border-border bg-card/80 py-3 font-semibold">⚙ Settings</button>
                <button onClick={() => setMenuPanel(menuPanel==="help"?null:"help")} className="flex-1 rounded-2xl border border-border bg-card/80 py-3 font-semibold">❓ Help</button>
              </div>
              {menuPanel==="settings" && <div className="rounded-2xl border border-border bg-card/90 p-4 text-left text-sm">Block size: {(["S","M","L"] as const).map(z=>(<button key={z} onClick={()=>setSize(z)} className={cn("mx-1 rounded-md px-2.5 py-1 font-semibold",size===z?"bg-primary text-primary-foreground":"bg-muted")}>{z}</button>))}<p className="mt-2 text-muted-foreground">Pinch 0.34 start / 0.46 release · WebXR hit-test + anchors</p></div>}
              {menuPanel==="help" && <div className="rounded-2xl border border-border bg-card/90 p-4 text-left text-sm">▶ Start AR: floor par camera ghumao, ring dikhe to tap — build room mein lock.<br/>✋ Hand Cam: pinch se block pakdo.<br/>🎢 Track banao, Ride dabao.<br/>🚗 Drive: car chalao, GAS/BRAKE dabao.</div>}
            </div>
            <p className="mt-5 text-xs tracking-widest text-muted-foreground">AR · HAND PINCH · COASTER · DRIVE</p>
          </div>
        ) : (
          <div className="relative w-full max-w-sm rounded-3xl border border-border bg-card/80 p-6 text-left backdrop-blur">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/20 text-primary"><Camera /></div>
            <h2 className="mt-4 text-center font-display text-xl font-semibold">Camera permission</h2>
            <p className="mt-2 text-center text-sm text-muted-foreground">BlockAR uses your rear camera to place blocks in your room.</p>
            <ul className="mt-5 space-y-3 text-sm">
              {["Back camera (environment)", xrOk ? "WebXR AR supported on this device" : "Rear-camera preview mode (room-locked AR requires WebXR)", "Touch building — tap & drag"].map((t) => (
                <li key={t} className="flex items-center gap-3"><span className="flex h-5 w-5 items-center justify-center rounded-full bg-success text-background"><Check className="h-3 w-3" /></span>{t}</li>
              ))}
            </ul>
            {xrOk ? (
              <>
                <button onClick={() => { setStage("build"); setTimeout(() => { void enterXR(); }, 400); }} className="mt-6 w-full rounded-2xl bg-primary py-3.5 font-semibold text-primary-foreground">Start Room AR</button>
                <button onClick={allowCamera} className="mt-2 w-full rounded-2xl border border-border py-3 text-sm font-medium">Camera preview only</button>
              </>
            ) : (
              <button onClick={allowCamera} className="mt-6 w-full rounded-2xl bg-primary py-3.5 font-semibold text-primary-foreground">Allow Camera</button>
            )}
            <button onClick={() => setStage("build")} className="mt-2 w-full py-2 text-sm text-muted-foreground">Continue without camera</button>
          </div>
        )}
      </main>
    );
  }

  return (
    <main ref={overlayRef} className="fixed inset-0 overflow-hidden bg-background text-foreground select-none">
      <video ref={videoRef} playsInline muted style={{ zIndex: 0 }} className={cn("absolute inset-0 h-full w-full object-cover", !camOk && "invisible")} />
      {/* Build stamp: bottom-left corner, shows deployed commit + build time */}
      <div className="pointer-events-none absolute bottom-1 left-2 z-50 text-[10px] font-mono text-muted-foreground/60">
        {typeof __BUILD_STAMP__ !== "undefined" ? __BUILD_STAMP__ : ""}
      </div>
      {!camOk && <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_50%_70%,var(--glow),transparent_65%)]" />}
      {stage === "build" && <canvas ref={canvasRef} className="absolute inset-0 h-full w-full touch-none" />}
      <canvas ref={handCanvas} className="pointer-events-none absolute inset-0 h-full w-full" />
      {(xrLive || camOwner.xr) && (
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3">
          <div className="relative h-44 w-44"><div className="absolute inset-0 animate-ping rounded-full border-2 border-sky-400/70" /><div className="absolute inset-6 rounded-full border-2 border-sky-300" /><div className="absolute inset-14 rounded-full border border-sky-200/80" /></div>
          <div className="rounded-full bg-black/55 px-4 py-1.5 text-sm text-white">Point your camera at the floor and wait...</div>
          <div className="rounded-full bg-black/55 px-3 py-1 text-xs text-emerald-300">● Tracking...</div>
        </div>
      )}
      {hand === "on" && (
        <>
          <div className="pointer-events-none absolute left-3 top-24 z-20 flex h-24 w-24 items-center justify-center rounded-full border-2 border-brand-cyan/70 bg-black/45 text-center text-[9px] font-bold text-brand-cyan">✋<br/>HAND<br/>RADAR</div>
          <div className="pointer-events-none absolute left-1/2 top-20 z-20 -translate-x-1/2 rounded-full bg-black/55 px-3 py-1 text-xs font-semibold text-white">{pinch || handStatus==="grabbing" ? "Grabbed!" : "Pinch to Grab"}</div>
          <div className="pointer-events-none absolute left-1/2 top-28 z-20 -translate-x-1/2 rounded-full bg-black/55 px-3 py-1 text-[11px] font-semibold text-emerald-300">{handTele.tracking ? `HAND: ${handTele.pinch ? "PINCH" : "TRACKING"} (${handTele.ratio.toFixed(2)}) · ${handTele.fps} FPS` : `HAND: SEARCHING · ${handTele.fps} FPS`}</div>
        </>
      )}
      {vrSplit && riding && <div className="pointer-events-none absolute inset-y-0 left-1/2 z-30 w-1 -translate-x-1/2 bg-black/80" />}
      {handLabels.map((l) => (
        <div key={l.side} className="pointer-events-none absolute -translate-x-1/2 rounded-full border border-success/60 bg-background/60 px-2 py-0.5 text-[10px] font-bold tracking-wider text-success" style={{ left: l.x, top: l.y - 38 }}>{l.text}</div>
      ))}

      {stage === "scanning" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-6 bg-background/40">
          <div className="rounded-full border border-border bg-card/70 px-4 py-2 text-sm backdrop-blur">Scanning for surface…</div>
          <div className="relative h-40 w-40"><div className="absolute inset-0 animate-ping rounded-full border-2 border-brand-cyan/60" /><ScanLine className="absolute inset-0 m-auto h-12 w-12 text-brand-cyan" /></div>
          {camErr && <p className="max-w-xs text-center text-sm text-muted-foreground">{camErr}</p>}
        </div>
      )}

      {stage === "build" && (
        <div className="pointer-events-none absolute inset-0 flex flex-col p-3 pt-[max(env(safe-area-inset-top),12px)] pb-[max(env(safe-area-inset-bottom),12px)]">
          {/* top */}
          <div className="flex items-start justify-between gap-2">
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2"><Logo className="h-9 w-9" /><div><div className="font-display text-xl font-bold leading-none">Block<span className="text-brand-cyan">AR</span></div><div className="text-[11px] text-muted-foreground">{info.count} blocks</div></div></div>
              {guide && (
                <button onClick={() => setGuide(false)} className="pointer-events-auto hud max-w-[210px] p-3 text-left">
                  <div className="flex items-center gap-2 font-display text-sm font-semibold"><Pointer className="h-4 w-4 text-brand-cyan" />How to play</div>
                  <ol className="mt-1.5 list-decimal space-y-0.5 pl-4 text-xs text-foreground/80">
                    <li>Aim the green marker</li><li>Tap to place a block</li><li>Drag to build lines & walls</li><li>Pinch/drag or touch to build</li>
                  </ol>
                  <div className="mt-1 text-[10px] text-muted-foreground">tap to hide</div>
                </button>
              )}
              {/* Hand Status & HUD */}
              <div className="flex flex-col gap-1">
                <button
                  type="button"
                  onClick={toggleHands}
                  disabled={hand === "starting" || hand === "initializing"}
                  className={cn(
                    "hud pointer-events-auto flex w-[116px] flex-col items-start gap-1 p-2 text-[10px] select-none transition-all active:scale-95 border",
                    hand === "on" ? "border-brand-cyan bg-card/95 shadow-md" : hand === "error" ? "border-destructive bg-destructive/10" : "border-border/60 hover:border-brand-cyan/50",
                    (hand === "starting" || hand === "initializing") && "cursor-wait opacity-70"
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-1 font-semibold uppercase tracking-wider">
                    <div className="flex items-center gap-1.5">
                      <Hand className={cn("h-3.5 w-3.5", hand === "on" ? "text-brand-cyan" : "text-muted-foreground")} />
                      <span>{hand === "off" ? "Hand: OFF" : hand === "starting" ? "Hand: STARTING" : hand === "initializing" ? "Hand: INIT" : hand === "error" ? "Hand: ERROR" : `Hand: ${handStatus.toUpperCase()}`}</span>
                    </div>
                    <span className={cn("h-2 w-2 rounded-full", {
                      "bg-success animate-pulse": hand === "on" && handStatus === "tracking",
                      "bg-brand-cyan animate-ping": hand === "on" && handStatus === "pinching",
                      "bg-brand-pink": hand === "on" && handStatus === "grabbing",
                      "bg-amber-400": hand === "on" && handStatus === "frozen",
                      "bg-yellow-400 animate-spin": hand === "on" && handStatus === "reacquiring",
                      "bg-destructive": hand === "error",
                      "bg-muted-foreground": hand === "off" || handStatus === "lost",
                    })} />
                  </div>
                  <div className="flex flex-col text-[8.5px] leading-tight text-muted-foreground">
                    <span className="font-semibold text-foreground/90">
                      {backendType}
                    </span>
                    <span>
                      {hand === "off" ? "Tap to enable" : hand === "error" ? (handError?.slice(0, 24) || "Failed") : hand === "on" ? (handSeen ? "Hand detected" : framingHint ? "Whole hand in frame?" : "Looking for hand…") : "Please wait…"}
                    </span>
                  </div>
                </button>
                <a href="/hand-lab" className="hud pointer-events-auto px-1.5 py-0.5 text-center text-[9px] font-semibold text-brand-cyan">Open Hand Lab</a>
                <button onClick={() => setDebugOpen(!debugOpen)} className="hud pointer-events-auto px-1.5 py-0.5 text-[9px] text-muted-foreground hover:text-foreground">
                  {debugOpen ? "Hide Dev Logs" : "Dev Test Logs"}
                </button>
              </div>
              <div className="hud pointer-events-auto flex w-[76px] flex-col items-center gap-1 p-1.5 text-[10px]">
                <span className="text-muted-foreground">Block size</span>
                <div className="flex gap-1">
                  {(["S", "M", "L"] as const).map((z) => (
                    <button key={z} onClick={() => setSize(z)} className={cn("h-6 w-6 rounded-md text-xs font-semibold", size === z ? "bg-primary text-primary-foreground" : "bg-muted")}>{z}</button>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex flex-col items-end gap-2">
              <div className="hud flex items-center gap-2 px-3 py-2 text-xs">
                <Camera className="h-4 w-4" />
                {/* camOk only tracks the DOM stream; during AR the camera is live
                    through the XR session, so "Camera off" would be a lie. */}
                <span>{camOk ? "Back camera" : camOwner.xr || xrLive ? "AR camera" : "Camera off"}</span>
                <span className={cn("h-2 w-2 rounded-full", camOk || camOwner.xr || xrLive ? "bg-success" : "bg-muted-foreground")} />
              </div>
              {xrOk && !engine.current?.isXR() && (
                <button onClick={enterXR} className="pointer-events-auto rounded-xl bg-success px-3 py-2 text-xs font-semibold text-background">▶ Start AR</button>
              )}
              {(xrLive || camOwner.xr) && <button onClick={() => { engine.current?.reAnchor(); setToast("📍 Tap the floor to re-anchor"); }} className="pointer-events-auto rounded-xl bg-sky-500 px-3 py-2 text-xs font-semibold text-white">📍 Re-Anchor</button>}
              <button onClick={ride} className="pointer-events-auto rounded-xl bg-success px-3 py-2 text-xs font-semibold text-background">{riding ? "Exit Ride" : "🎢 Ride"}</button>
              <div className="hud px-3 py-1.5 text-[11px]">{depth.meters!=null ? `Depth: ${depth.meters.toFixed(2)}m` : depth.on ? "Depth: Scanning..." : "Depth: OFF"}</div>
              <button onClick={() => { setDrive(!drive); if(!drive){ carRef.current={x:0,z:6,angle:0,speed:0,damage:0,gas:false,brake:false,steer:0}; setCar({x:0,z:6,angle:0,speed:0,damage:0}); } }} className="pointer-events-auto rounded-xl bg-blue-600 px-3 py-2 text-xs font-semibold text-white">🚗 Drive</button>
              <div className="hud pointer-events-auto flex flex-col p-1">
                {[
                  { l: "Save", I: Save, f: save, c: "text-brand-cyan", ok: true },
                  { l: "Load", I: FolderOpen, f: () => setSaveOpen(true), c: "text-brand-violet", ok: true },
                  { l: "Undo", I: Undo2, f: () => engine.current?.undo(), c: "text-brand-orange", ok: info.canUndo },
                  { l: "Redo", I: Redo2, f: () => engine.current?.redo(), c: "text-success", ok: info.canRedo },
                ].map(({ l, I, f, c, ok }) => (
                  <button key={l} onClick={f} disabled={!ok} className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs disabled:opacity-35 active:bg-accent"><I className={cn("h-4 w-4", c)} />{l}</button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex-1" />
          {debugOpen && (
            <div className="hud pointer-events-auto mb-2 max-h-40 overflow-y-auto p-2 font-mono text-[10px] text-foreground/80">
              <div className="flex items-center justify-between font-bold text-foreground">
                <span>Developer Test Diagnostics</span>
                <button onClick={() => setDebugOpen(false)}><X className="h-3 w-3" /></button>
              </div>
              <div className="mt-1 space-y-0.5">
                <div>Backend: {capability?.backend || "detecting..."}</div>
                <div>WebXR: {capability?.webxrSupported ? "YES" : "NO"} | AR: {capability?.immersiveArSupported ? "YES" : "NO"} | Hit-Test: {capability?.hitTestSupported ? "YES" : "NO"} | Planes: {capability?.planeDetectionSupported ? "YES" : "NO"} | Hands: {capability?.handTrackingSupported ? "YES" : "NO"}</div>
                <div>Rear Camera: {capability ? capability.rearCameraAvailable.toUpperCase() : "detecting..."}</div>
                {capability?.nonArFallbackReason && (
                  <div className="text-brand-cyan">Non-AR Fallback: {capability.nonArFallbackReason}</div>
                )}
                {capability?.backend === "fallback-rear" && (
                  <div className="text-amber-400">{FALLBACK_LIMITATION}</div>
                )}
                <div className="font-semibold text-brand-cyan mt-1">Telemetry Events:</div>
                {deviceTelemetry.getLogs().slice(-15).map((l, idx) => (
                  <div key={idx} className="text-[9px] text-muted-foreground">[{Math.round(l.timestamp)}ms] {l.event}{l.meta ? ` ${JSON.stringify(l.meta)}` : ""}</div>
                ))}
              </div>
            </div>
          )}
          {riding ? null : aiOpen ? (
            <div className="hud pointer-events-auto mb-2 p-2">
            <div className="mb-2 flex flex-wrap gap-1.5">{["Build a modern house with a garden","Royal castle with coaster","Mega coaster park","Clear"].map(ex=>(<button key={ex} type="button" disabled={aiBusy} onClick={()=>runAI(ex)} className="rounded-full bg-muted px-2.5 py-1 text-[11px]">🤖 {ex}</button>))}</div>
            <form onSubmit={(e) => { e.preventDefault(); runAI(); }} className="flex items-center gap-2">
              <Sparkles className="ml-1 h-5 w-5 shrink-0 text-brand-pink" />
              <input autoFocus value={aiText} onChange={(e) => setAiText(e.target.value)} maxLength={300} placeholder="Type anything… a house, a tree, a car" className="min-w-0 flex-1 bg-transparent py-2 text-sm outline-none placeholder:text-muted-foreground" />
              <button disabled={aiBusy || !aiText.trim()} className="rounded-xl bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground disabled:opacity-50">{aiBusy ? "✨ Generating..." : "Build"}</button>
              <button type="button" aria-label="Close" onClick={() => setAiOpen(false)} className="p-1 text-muted-foreground"><X className="h-4 w-4" /></button>
            </form></div>
          ) : (
            <button onClick={() => setAiOpen(true)} className="pointer-events-auto mx-auto mb-2 flex items-center gap-2 rounded-full bg-gradient-to-r from-brand-violet to-brand-pink px-4 py-2 text-sm font-semibold text-primary-foreground shadow-lg"><Sparkles className="h-4 w-4" />🤖 AI Build</button>
          )}
          {mode === "track" && !riding && (
            <div className="hud pointer-events-auto mb-2 flex items-center justify-between gap-1 p-1.5 text-[10px]">
              {[
                { l: "Hill up", I: ArrowUp, f: () => co()?.raiseLast(1), ok: trackN > 0 },
                { l: "Down", I: ArrowDown, f: () => co()?.raiseLast(-1), ok: trackN > 0 },
                { l: "Undo pt", I: Undo2, f: () => { co()?.removeLast(); syncTrack(); }, ok: trackN > 0 },
                { l: loop ? "Loop on" : "Loop off", I: Repeat, f: () => setLoop(!loop), ok: true },
                { l: "Demo", I: Wand2, f: () => { co()?.loadGrid(DEMO, true); setLoop(true); syncTrack(); setToast("Demo coaster built — press Ride!"); }, ok: true },
                { l: "Clear", I: Trash2, f: () => { co()?.clear(); syncTrack(); }, ok: trackN > 0 },
              ].map(({ l, I, f, ok }) => (
                <button key={l} onClick={f} disabled={!ok} className="flex flex-1 flex-col items-center gap-0.5 rounded-lg py-1.5 disabled:opacity-35 active:bg-accent"><I className="h-4 w-4 text-brand-cyan" />{l}</button>
              ))}
            </div>
          )}
          {(riding) && (
            <div className="pointer-events-auto mx-auto mb-2 flex items-center gap-2">
              <button onClick={ride} className={cn("flex items-center gap-2 rounded-full px-5 py-2.5 font-display text-sm font-semibold shadow-lg", riding ? "bg-destructive text-destructive-foreground" : "bg-success text-background")}>
                {riding ? <><Square className="h-4 w-4" />Exit Ride</> : <><Play className="h-4 w-4" />🎢 Ride Mode ▶</>}
              </button>
              <button onClick={togglePov} className="hud flex items-center gap-1.5 px-3 py-2.5 text-xs"><Eye className="h-4 w-4 text-brand-cyan" />{pov ? "FPV" : "Chase"}</button>
              {riding && <div className="hud px-3 py-2.5 font-display text-sm font-semibold tabular-nums">{speed} KM/H</div>}
              {riding && <button onClick={() => setVrSplit(!vrSplit)} className="hud px-3 py-2.5 text-xs font-semibold">{vrSplit ? "VR 3D ON" : "VR 3D"}</button>}
            </div>
          )}
          {handsPausedByXR(camOwner) && !rawPending && (
            <div role="status" className="hud pointer-events-auto mx-auto mb-2 flex max-w-sm items-center gap-2 px-3 py-2 text-xs">
              <Hand className="h-4 w-4 shrink-0 text-brand-cyan" />
              <span>This phone can't share the AR camera — switching to rear-camera hand mode. Your build stays anchored.</span>
              <button onClick={() => { void engine.current?.stopXR(true); }} className="shrink-0 rounded-lg bg-primary px-2 py-1 font-semibold text-primary-foreground">Use hands</button>
            </div>
          )}
          {saveOpen && (
            <div className="hud pointer-events-auto mx-auto mb-2 w-full max-w-sm p-4 text-center">
              <div className="font-display text-lg font-bold">{savedMsg ? "✅ Game Saved!" : "Save / Load World"}</div>
              <div className="mt-3 flex gap-2">{[1,2,3].map(n=>(<button key={n} onClick={()=>setSaveSlot(n)} className={cn("flex-1 rounded-xl py-3 text-sm font-semibold",saveSlot===n?"bg-primary text-primary-foreground":"bg-muted")}>Slot {n}</button>))}</div>
              <div className="mt-3 flex gap-2">
                <button onClick={()=>saveToSlot(saveSlot)} className="flex-1 rounded-xl bg-success py-2.5 font-semibold text-background">Save</button>
                <button onClick={()=>loadSlot(saveSlot)} className="flex-1 rounded-xl bg-primary py-2.5 font-semibold text-primary-foreground">Load</button>
                <button onClick={()=>deleteSlot(saveSlot)} className="flex-1 rounded-xl bg-destructive py-2.5 font-semibold text-destructive-foreground">Delete</button>
                <button onClick={()=>{setSaveOpen(false);setSavedMsg(false);}} className="rounded-xl bg-muted px-3 py-2.5">✕</button>
              </div>
            </div>
          )}
          {drive && (
            <div className="pointer-events-auto relative mx-auto mb-2 h-56 w-full max-w-md overflow-hidden rounded-3xl border border-blue-400/50 bg-gradient-to-b from-sky-900/80 to-emerald-900/80">
              <div className="absolute left-3 top-3 rounded-xl bg-black/55 px-3 py-1.5 font-display text-sm font-bold text-white">{car.speed} KM/H</div>
              <div className="absolute right-3 top-3 rounded-xl bg-black/55 px-3 py-1.5 text-sm font-bold text-white">Damage: {car.damage}%</div>
              <div className="absolute left-1/2 top-3 -translate-x-1/2 rounded-full bg-black/55 px-3 py-1 text-[11px] text-white">{carCam} camera</div>
              {(engine.current?.serialize() ?? []).slice(0,60).map((b:any,i:number)=>(<div key={i} className="absolute h-3 w-3 rounded-sm" style={{background:b.color,left:`${50+b.x*3}%`,top:`${55+b.z*3}%`}} />))}
              <div className="absolute text-4xl transition-all duration-100" style={{left:`calc(${50+car.x*3}% - 20px)`,top:`calc(${55+car.z*3}% - 20px)`,transform:`rotate(${car.angle}rad)`}}>🚙</div>
              <div aria-label="Steering Wheel" className="absolute bottom-3 left-3 flex h-20 w-20 touch-none items-center justify-center rounded-full border-4 border-white/70 bg-black/45 text-2xl"
                onPointerDown={(e)=>{carRef.current.steer=0; (e.target as HTMLElement).setPointerCapture(e.pointerId);}}
                onPointerMove={(e)=>{ const r=(e.currentTarget as HTMLElement).getBoundingClientRect(); carRef.current.steer=Math.max(-1,Math.min(1,((e.clientX-r.left)/r.width-0.5)*2)); }}
                onPointerUp={()=>{carRef.current.steer=0;}}>🛞</div>
              <div className="absolute bottom-3 right-3 flex gap-2">
                <button className="rounded-2xl bg-red-600 px-4 py-4 font-bold text-white" onPointerDown={()=>carRef.current.brake=true} onPointerUp={()=>carRef.current.brake=false} onPointerLeave={()=>carRef.current.brake=false}>BRAKE</button>
                <button className="rounded-2xl bg-green-600 px-5 py-4 font-bold text-white" onPointerDown={()=>carRef.current.gas=true} onPointerUp={()=>carRef.current.gas=false} onPointerLeave={()=>carRef.current.gas=false}>GAS</button>
              </div>
              <div className="absolute bottom-3 left-1/2 flex -translate-x-1/2 gap-1.5">
                <button onClick={()=>setCarCam(carCam==="Chase"?"Cockpit":"Chase")} className="rounded-lg bg-black/60 px-2 py-1.5 text-[11px] font-semibold text-white">{carCam}</button>
                <button onClick={()=>{carRef.current={x:0,z:6,angle:0,speed:0,damage:0,gas:false,brake:false,steer:0};setCar({x:0,z:6,angle:0,speed:0,damage:0});}} className="rounded-lg bg-black/60 px-2 py-1.5 text-[11px] font-semibold text-white">Reset Car</button>
                <button onClick={()=>setDrive(false)} className="rounded-lg bg-primary px-2 py-1.5 text-[11px] font-semibold text-primary-foreground">Back to Build</button>
              </div>
            </div>
          )}
          {toast && <div className="mx-auto mb-2 rounded-full bg-primary px-4 py-1.5 text-sm font-medium text-primary-foreground">{toast}</div>}
          {handoffMsg && <div role="status" className="mx-auto mb-2 rounded-full bg-amber-500 px-4 py-1.5 text-sm font-medium text-black">{handoffMsg}</div>}
          {showCamDebug && <DiagnosticsOverlay defaultOpen />}

          {/* bottom */}
          <div className="pointer-events-auto mb-2 flex items-end justify-between">
            <div aria-label="Virtual Joystick" className="flex h-24 w-24 touch-none items-center justify-center rounded-full border-2 border-white/40 bg-black/35 text-[10px] font-bold text-white"
              onPointerDown={(e)=>{ joyRef.current={x:e.clientX,y:e.clientY}; }}
              onPointerMove={(e)=>{ if(!joyRef.current) return; engine.current?.moveOrbit((e.clientX-joyRef.current.x)/18,(e.clientY-joyRef.current.y)/18); joyRef.current={x:e.clientX,y:e.clientY}; }}
              onPointerUp={()=>{joyRef.current=null;}} onPointerCancel={()=>{joyRef.current=null;}}>🕹️<br/>MOVE</div>
            <div className="hud flex items-center gap-1.5 px-2 py-1.5 text-xs">
              <span>Layer Y {layerY}</span>
              <button onClick={()=>{const n=layerY+1;setLayerY(n);engine.current?.setLayerOffset(n);}} className="rounded-lg bg-primary px-2.5 py-1.5 font-bold text-primary-foreground">Y+</button>
              <button onClick={()=>{const n=Math.max(0,layerY-1);setLayerY(n);engine.current?.setLayerOffset(n);}} className="rounded-lg bg-muted px-2.5 py-1.5 font-bold">Y-</button>
            </div>
          </div>
          <div className={cn("pointer-events-auto flex flex-col gap-2", riding && pov && "hidden")}>
            <div className={cn("flex gap-2", mode === "track" && "hidden")}>
              <div className="hud flex flex-1 justify-between p-1.5">
                {SHAPES.map(({ id, label, Icon }) => (
                  <button key={id} onClick={() => setShape(id)} className={cn("flex flex-1 flex-col items-center gap-0.5 rounded-xl py-1.5 text-[10px]", shape === id ? "bg-primary/25 text-foreground ring-1 ring-brand-cyan" : "text-muted-foreground")}>
                    <Icon className="h-5 w-5" />{label}
                  </button>
                ))}
              </div>
              <div className="hud grid grid-cols-3 gap-1.5 p-2">
                {COLORS.map((c) => (
                  <button key={c} aria-label={`Color ${c}`} onClick={() => setColor(c)} style={{ background: c }} className={cn("h-6 w-6 rounded-full", color === c && "ring-2 ring-foreground ring-offset-2 ring-offset-card")} />
                ))}
              </div>
            </div>
            <div className="hud flex items-center gap-3 px-4 py-2.5 text-xs text-foreground/85"><activeMode.Icon className="h-4 w-4 shrink-0 text-brand-cyan" />{hint ?? activeMode.hint}</div>
            <div className="hud flex p-1.5">
              {MODES.map(({ id, label, Icon }) => (
                <button key={id} onClick={() => setMode(id)} className={cn("flex flex-1 flex-col items-center gap-0.5 rounded-xl py-2 text-[11px] font-medium", mode === id ? "bg-primary text-primary-foreground" : "text-muted-foreground")}>
                  <Icon className="h-5 w-5" />{label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
