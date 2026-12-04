/**
 * Shared WebSocket protocol types for backend-frontend communication.
 *
 * Backend -> Frontend: draw/surface commands, request proxies for measureText/displayInfo
 * Frontend -> Backend: input events, replies to measurement requests, lifecycle signals
 */

import type { AbjectId } from '../src/core/types.js';
import type { ScreenAnchor } from '../src/ui/gl/scene-types.js';

// =============================================================================
// Common
// =============================================================================

export interface WsEnvelope {
  type: string;
  requestId?: string;
}

// =============================================================================
// Backend -> Frontend messages
// =============================================================================

export interface CreateSurfaceMsg extends WsEnvelope {
  type: 'createSurface';
  surfaceId: string;
  objectId: AbjectId;
  rect: { x: number; y: number; width: number; height: number };
  zIndex: number;
  inputPassthrough?: boolean;
  title?: string;
  /** Window paints no background; the compositor skips its focus-glow halo. */
  transparent?: boolean;
  /** Whether the phone's Exposé may flick this surface closed (default true).
   * System rails (taskbar, switchers, toolbars) set this false. */
  closable?: boolean;
  /** No title bar: the content clip for window 3D insets nothing (default false). */
  chromeless?: boolean;
  /** On a zoomable camera (the phone) the surface stays pinned to this spot of
   * the screen at a readable scale (see SCREEN_ANCHORS in scene-types.ts). */
  screenAnchor?: ScreenAnchor;
}

export interface SetSurfaceTitleMsg extends WsEnvelope {
  type: 'setSurfaceTitle';
  surfaceId: string;
  title: string;
}

export interface DestroySurfaceMsg extends WsEnvelope {
  type: 'destroySurface';
  surfaceId: string;
}

export interface DrawMsg extends WsEnvelope {
  type: 'draw';
  commands: Array<{
    type: string;
    surfaceId: string;
    params: unknown;
  }>;
}

export interface MoveSurfaceMsg extends WsEnvelope {
  type: 'moveSurface';
  surfaceId: string;
  x: number;
  y: number;
}

export interface ResizeSurfaceMsg extends WsEnvelope {
  type: 'resizeSurface';
  surfaceId: string;
  width: number;
  height: number;
}

export interface SetZIndexMsg extends WsEnvelope {
  type: 'setZIndex';
  surfaceId: string;
  zIndex: number;
}

export interface SetFocusedMsg extends WsEnvelope {
  type: 'setFocused';
  surfaceId: string;
  /** Accent color for the compositor's focus-glow halo (theme accent). */
  glowColor?: string;
  /** Window corner radius so the halo matches the window silhouette. */
  glowRadius?: number;
}

export interface MeasureTextRequestMsg extends WsEnvelope {
  type: 'measureTextRequest';
  requestId: string;
  surfaceId: string;
  text: string;
  font: string;
}

export interface DisplayInfoRequestMsg extends WsEnvelope {
  type: 'displayInfoRequest';
  requestId: string;
}

/** Ask a client what its GPU offers and how its scene is running (UIServer getSceneInfo). */
export interface SceneInfoRequestMsg extends WsEnvelope {
  type: 'sceneInfoRequest';
  requestId: string;
}

export interface SetSelectedTextMsg extends WsEnvelope {
  type: 'setSelectedText';
  text: string;
}

export interface SetSurfaceVisibleMsg extends WsEnvelope {
  type: 'setSurfaceVisible';
  surfaceId: string;
  visible: boolean;
}

export interface SetSurfaceWorkspaceMsg extends WsEnvelope {
  type: 'setSurfaceWorkspace';
  surfaceId: string;
  workspaceId: string;
}

export interface SetActiveWorkspaceMsg extends WsEnvelope {
  type: 'setActiveWorkspace';
  workspaceId: string;
}

export interface ClipboardWriteMsg extends WsEnvelope {
  type: 'clipboardWrite';
  text: string;
}

export interface ClipboardWriteImageMsg extends WsEnvelope {
  type: 'clipboardWriteImage';
  image: string;
}

export interface OpenUrlMsg extends WsEnvelope {
  type: 'openUrl';
  url: string;
}

export interface StartWindowDragMsg extends WsEnvelope {
  type: 'startWindowDrag';
  surfaceId: string;
  dragType: 'move' | 'resize';
  edge?: string;
}

export interface SetSurfaceResizableMsg extends WsEnvelope {
  type: 'setSurfaceResizable';
  surfaceId: string;
  resizable: boolean;
}

export interface ShowMobileKeyboardMsg extends WsEnvelope {
  type: 'showMobileKeyboard';
  show: boolean;
  /** The surface holding the focused text field (optional; older widgets omit it). */
  surfaceId?: string;
  /** The field's rect in that surface's local px, so the phone can keep it above the keyboard. */
  rect?: { x: number; y: number; width: number; height: number };
}

/**
 * Ask the backend to close the window owning a surface. Sent by the mobile
 * Exposé when a window is flicked up to close. Routed to WindowManager,
 * which replays the same close path as the title-bar close button.
 */
export interface CloseWindowMsg extends WsEnvelope {
  type: 'closeWindow';
  surfaceId: string;
}

/**
 * Update the canvas cursor. Sent only when the cursor hint actually
 * changes — the backend throttles redundant updates so we don't burn
 * messages while the mouse is moving freely.
 */
export interface SetCursorMsg extends WsEnvelope {
  type: 'setCursor';
  cursor: string;
}

export interface CaptureSurfaceRequestMsg extends WsEnvelope {
  type: 'captureSurfaceRequest';
  requestId: string;
  surfaceId: string;
}

export interface CaptureDesktopRequestMsg extends WsEnvelope {
  type: 'captureDesktopRequest';
  requestId: string;
}

/**
 * Ask the client to open a native file picker. The chosen file(s) come back as
 * one or more {@link FileUploadMsg} carrying base64 chunks tagged with the same
 * surfaceId so the backend can route them to the surface that requested them.
 */
export interface OpenFilePickerMsg extends WsEnvelope {
  type: 'openFilePicker';
  surfaceId: string;
  /** Optional `accept` attribute for the file input (e.g. 'image/*,.pdf'). */
  accept?: string;
  /** Allow selecting multiple files. */
  multiple?: boolean;
}

// =============================================================================
// Auth messages (server -> client)
// =============================================================================

export interface AudioPlayMsg extends WsEnvelope {
  type: 'audioPlay';
  playbackId: string;
  /** http(s) URL or data: URI (abject:// refs are resolved server-side first). */
  source: string;
  volume?: number;
  loop?: boolean;
}

export interface AudioControlMsg extends WsEnvelope {
  type: 'audioControl';
  action: 'pause' | 'resume' | 'stop' | 'stopAll';
  playbackId?: string;
}

/**
 * One voice of a synthesized Web Audio graph (server -> client). Each voice is
 * an oscillator or a white-noise source, optionally band-limited by a biquad
 * filter, shaped by an attack/hold/release gain envelope, and scheduled at a
 * start offset. This lets Abjects synthesize tones, drones, and SFX without a
 * DOM/AudioContext of their own — the sandboxed backend can't run Web Audio.
 */
export interface AudioVoiceSpec {
  /** 'osc' (default) is a periodic oscillator; 'noise' is a white-noise buffer. */
  source?: 'osc' | 'noise';
  /** Oscillator waveform (osc only). Default 'sine'. */
  wave?: 'sine' | 'square' | 'sawtooth' | 'triangle';
  /** Oscillator base frequency in Hz (osc only). Default 220. */
  freq?: number;
  /** Exponential frequency glide to `to` Hz over `time` seconds from voice start (osc only). */
  freqRamp?: { to: number; time: number };
  /** Optional biquad filter applied to the source. */
  filter?: { type: 'lowpass' | 'highpass' | 'bandpass' | 'notch'; freq: number; q?: number };
  /** Peak gain 0..1. Default 0.2. */
  gain?: number;
  /** Attack ramp seconds to peak. Default 0.01. */
  attack?: number;
  /** Seconds held at peak before release. Default = duration. */
  hold?: number;
  /** Release ramp seconds to silence. Default 0.1. */
  release?: number;
  /** Start offset in seconds from playback start. Default 0. */
  start?: number;
  /** Sustain seconds (ignored when the graph loops). Default 0.3. */
  duration?: number;
}

export interface AudioGraphMsg extends WsEnvelope {
  type: 'audioGraph';
  playbackId: string;
  voices: AudioVoiceSpec[];
  /** Master gain 0..1. Default 1. */
  volume?: number;
  /** When true, voices sustain at peak until stopped instead of running their envelope once. */
  loop?: boolean;
}

export interface MediaCaptureRequestMsg extends WsEnvelope {
  type: 'mediaCaptureRequest';
  requestId: string;
  audio: boolean;
  video: boolean;
  /** true = getDisplayMedia (screen share) instead of camera/mic. */
  display: boolean;
}

export interface MediaCaptureFrameRequestMsg extends WsEnvelope {
  type: 'mediaCaptureFrameRequest';
  requestId: string;
  streamId: string;
}

export interface MediaRecordStartMsg extends WsEnvelope {
  type: 'mediaRecordStart';
  recordingId: string;
  streamId: string;
  maxDurationMs?: number;
}

export interface MediaRecordStopMsg extends WsEnvelope {
  type: 'mediaRecordStop';
  recordingId: string;
}

export interface MediaStreamControlMsg extends WsEnvelope {
  type: 'mediaStreamControl';
  action: 'stopStream' | 'muteTrack';
  streamId?: string;
  trackId?: string;
  muted?: boolean;
}

/**
 * Speak text with the browser's built-in speechSynthesis. The client replies
 * with {@link SpeechSpeakReplyMsg} once the utterance starts (or fails), so
 * long passages never block the relay round-trip.
 */
export interface SpeechSpeakMsg extends WsEnvelope {
  type: 'speechSpeak';
  requestId: string;
  text: string;
  /** Voice name from speechSynthesis.getVoices(); default voice when omitted. */
  voice?: string;
}

/**
 * Live speech recognition on the client. When the Web Speech API is available
 * the reply carries the final transcript; otherwise the client records the
 * microphone for maxDurationMs and replies with the audio for server-side
 * transcription.
 */
export interface SpeechRecognizeRequestMsg extends WsEnvelope {
  type: 'speechRecognizeRequest';
  requestId: string;
  maxDurationMs?: number;
}

export interface SpeechVoicesRequestMsg extends WsEnvelope {
  type: 'speechVoicesRequest';
  requestId: string;
}

/**
 * Create (or reconfigure) a client-side video element for a video widget.
 * Exactly one of source (http(s)/data: URL) or streamId (a client-held
 * captured MediaStream) is set. Frames never cross the relay: the client
 * composites the element's current frame into the widget's surface rect
 * each animation frame (see the compositor's videoFrame regions).
 */
export interface VideoSetupMsg extends WsEnvelope {
  type: 'videoSetup';
  videoId: string;
  source?: string;
  streamId?: string;
  muted?: boolean;
  loop?: boolean;
  autoplay?: boolean;
}

export interface VideoControlMsg extends WsEnvelope {
  type: 'videoControl';
  videoId: string;
  action: 'play' | 'pause' | 'seek' | 'setMuted' | 'dispose';
  /** seek: target time in seconds; setMuted: 1 = muted, 0 = audible. */
  value?: number;
}

/**
 * Encoded video packets for a live stream the client decodes itself with
 * WebCodecs' VideoDecoder: the web viewer's page picture, or any stream an
 * abject opened. `key` restarts decoding; `codec` is the VideoDecoder codec
 * string. VP8 cannot say which colours it holds: they are BT.709, limited
 * range.
 */
export interface ViewerVideoChunkMsg extends WsEnvelope {
  type: 'viewerVideoChunk';
  /** Identifies the stream and the canvas it decodes into. */
  videoId: string;
  codec: string;
  width: number;
  height: number;
  key: boolean;
  chunks: Array<{ type: 'key' | 'delta'; timestamp: number; data: Uint8Array }>;
  /**
   * Counts this client's packets across all streams; acknowledged with
   * VideoAckMsg. Absent on the older route, which nothing acknowledges.
   */
  seq?: number;
}

/** A stream was closed: its decoder and last picture can go. */
export interface VideoStreamClosedMsg extends WsEnvelope {
  type: 'videoStreamClosed';
  videoId: string;
}

/** Which of these can the client decode? Answered with VideoDecodesMsg. */
export interface VideoProbeMsg extends WsEnvelope {
  type: 'videoProbe';
  codecs: string[];
}

/**
 * Content-addressed image transfer. Draw commands never carry image bytes:
 * a data: URI arriving from an abject is stored server-side by sha256 and
 * rewritten to `abx:sha256:<hex>`; each client receives the bytes once via
 * this message (binary in the wire codec — no base64) and resolves the ref
 * from its local cache on every subsequent repaint and replay.
 */
export interface ImageBlobMsg extends WsEnvelope {
  type: 'imageBlob';
  hash: string;
  mime: string;
  bytes: Uint8Array;
}

export interface AuthRequiredMsg extends WsEnvelope {
  type: 'authRequired';
}

export interface AuthNotRequiredMsg extends WsEnvelope {
  type: 'authNotRequired';
}

export interface AuthResultMsg extends WsEnvelope {
  type: 'authResult';
  success: boolean;
  token?: string;
  error?: string;
}

export type BackendToFrontendMsg =
  | CreateSurfaceMsg
  | DestroySurfaceMsg
  | DrawMsg
  | MoveSurfaceMsg
  | ResizeSurfaceMsg
  | SetZIndexMsg
  | SetFocusedMsg
  | MeasureTextRequestMsg
  | DisplayInfoRequestMsg
  | SceneInfoRequestMsg
  | SetSelectedTextMsg
  | SetSurfaceTitleMsg
  | SetSurfaceVisibleMsg
  | SetSurfaceWorkspaceMsg
  | SetActiveWorkspaceMsg
  | ClipboardWriteMsg
  | ClipboardWriteImageMsg
  | OpenUrlMsg
  | StartWindowDragMsg
  | SetSurfaceResizableMsg
  | ShowMobileKeyboardMsg
  | SetCursorMsg
  | CaptureSurfaceRequestMsg
  | CaptureDesktopRequestMsg
  | OpenFilePickerMsg
  | ImageBlobMsg
  | SceneOpsMsg
  | SetSceneThemeMsg
  | SetSurfaceTransformMsg
  | AttachSurfaceMsg
  | SurfaceEffectMsg
  | SetSurfaceModalMsg
  | SetSlabMotionMsg
  | SetSceneLibraryMsg
  | ExposeMsg
  | AudioPlayMsg
  | AudioControlMsg
  | AudioGraphMsg
  | MediaCaptureRequestMsg
  | MediaCaptureFrameRequestMsg
  | MediaRecordStartMsg
  | MediaRecordStopMsg
  | MediaStreamControlMsg
  | SpeechSpeakMsg
  | SpeechRecognizeRequestMsg
  | SpeechVoicesRequestMsg
  | VideoSetupMsg
  | VideoControlMsg
  | ViewerVideoChunkMsg
  | VideoStreamClosedMsg
  | VideoProbeMsg
  | AuthRequiredMsg
  | AuthNotRequiredMsg
  | AuthResultMsg;

// =============================================================================
// Frontend -> Backend messages
// =============================================================================

export interface InputMsg extends WsEnvelope {
  type: 'input';
  /** Set when the hit target is a 3D scene-vocabulary mesh node. */
  nodeId?: string;
  nodeScope?: 'window' | 'world';
  /** Owning abject for world-scope node hits. */
  nodeOwnerId?: string;
  inputType: 'mousedown' | 'mouseup' | 'mousemove' | 'mouseenter' | 'mouseleave' | 'keydown' | 'keyup' | 'wheel' | 'paste';
  surfaceId?: string;
  x?: number;
  y?: number;
  button?: number;
  key?: string;
  code?: string;
  modifiers?: {
    shift: boolean;
    ctrl: boolean;
    alt: boolean;
    meta: boolean;
  };
  deltaX?: number;
  deltaY?: number;
  pasteText?: string;
  globalX?: number;   // canvas-space X (for drag events — avoids stale local→global reconstruction)
  globalY?: number;   // canvas-space Y (for drag events)
}

export interface EndWindowDragMsg extends WsEnvelope {
  type: 'endWindowDrag';
  surfaceId: string;
  x: number;
  y: number;
}

/**
 * A client-side drag of a `draggable` scene node. The client moves the node
 * locally every frame; this carries the start, throttled moves (~10/s) and
 * the end (after any inertia settles). `position` is the dragged node's new
 * transform.position in its parent space. The backend updates its retained
 * copy, tells the node's owner (nodeInput dragStart / dragMove / dragEnd)
 * and shows the result to the other connected clients.
 */
export interface NodeDragMsg extends WsEnvelope {
  type: 'nodeDrag';
  phase: 'start' | 'move' | 'end';
  nodeScope: 'window' | 'world';
  /** Window scope: the surface whose subtree holds the node. */
  surfaceId?: string;
  /** World scope: the abject owning the node. */
  nodeOwnerId?: string;
  /** The dragged node (nearest draggable ancestor-or-self of the pressed node). */
  nodeId: string;
  /** The node the pointer pressed. */
  hitNodeId: string;
  position: [number, number, number];
  /** Pointer, window-relative for window scope, workspace px for world scope. */
  x?: number;
  y?: number;
  modifiers?: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean };
}

/**
 * The pointer pressed a `layer: 'stack'` world object that raises on press
 * (raiseOnClick or draggable). The backend moves the root node to the top
 * of the window stacking order (below the system rails) and broadcasts it.
 */
export interface RaiseWorldNodeMsg extends WsEnvelope {
  type: 'raiseWorldNode';
  ownerId: string;
  /** The stacked ROOT node. */
  nodeId: string;
}

/**
 * The user turned or dollied a window's `camera` node (orbit / zoom run in
 * the browser). 'start' is the press, 'move' arrives about 10 per second,
 * 'end' when the view comes to rest. `position` (the eye) and `target` are
 * in the camera node's parent space. The backend updates its retained copy
 * (so a reconnect restores the view), tells the owner (nodeInput
 * 'cameraChange') and shows the view to the other connected clients.
 */
export interface CameraChangeMsg extends WsEnvelope {
  type: 'cameraChange';
  phase: 'start' | 'move' | 'end';
  surfaceId: string;
  nodeId: string;
  position: [number, number, number];
  target: [number, number, number];
}

export interface MeasureTextReplyMsg extends WsEnvelope {
  type: 'measureTextReply';
  requestId: string;
  width: number;
}

export interface DisplayInfoReplyMsg extends WsEnvelope {
  type: 'displayInfoReply';
  requestId: string;
  width: number;
  height: number;
}

/** A client's scene capabilities (GPU limits, available effects) and running stats. */
export interface SceneInfoReplyMsg extends WsEnvelope {
  type: 'sceneInfoReply';
  requestId: string;
  capabilities: Record<string, unknown>;
  stats: Record<string, unknown>;
}

export interface CaptureSurfaceReplyMsg extends WsEnvelope {
  type: 'captureSurfaceReply';
  requestId: string;
  imageBase64: string;
  width: number;
  height: number;
}

export interface CaptureDesktopReplyMsg extends WsEnvelope {
  type: 'captureDesktopReply';
  requestId: string;
  imageBase64: string;
  width: number;
  height: number;
}

export interface SurfaceCreatedMsg extends WsEnvelope {
  type: 'surfaceCreated';
  surfaceId: string;
}

/**
 * Retained 3D scene operations: either for a surface's subtree (meshes,
 * lights, groups riding a window's slab) or, with world=true, for the
 * global scene graph in workspace coordinates, namespaced per owner.
 */
export interface SceneOpsMsg extends WsEnvelope {
  type: 'sceneOps';
  surfaceId: string;
  /** World scope: nodes attach to the desktop scene, not a window. */
  world?: boolean;
  /** Owning abject for world-scope nodes (namespacing + teardown). */
  ownerId?: string;
  ops: Array<Record<string, unknown>>;
}

/** Active workspace's palette subset for the 3D scene chrome and $tokens. */
export interface SetSceneThemeMsg extends WsEnvelope {
  type: 'setSceneTheme';
  theme: Record<string, unknown>;
}

/** One-shot client-side slab effect (shake, flash, pulse, burst, modal depth). */
export interface SurfaceEffectMsg extends WsEnvelope {
  type: 'surfaceEffect';
  surfaceId: string;
  /** Effect name or inline SlabEffectSpec. */
  effect: string | Record<string, unknown>;
  color?: string;
}

/**
 * Open, close or toggle Exposé on this client (the windows of the active
 * workspace spread into a grid to pick one). Visual and per client: each
 * client keeps its own Exposé, and backend rects never change.
 */
export interface ExposeMsg extends WsEnvelope {
  type: 'expose';
  action: 'show' | 'hide' | 'toggle';
}

/** Mark a surface modal (others recede while it shows). */
export interface SetSurfaceModalMsg extends WsEnvelope {
  type: 'setSurfaceModal';
  surfaceId: string;
  modal: boolean;
}

/** Desktop motion configuration (named effects, transitions, modal style). */
export interface SetSlabMotionMsg extends WsEnvelope {
  type: 'setSlabMotion';
  config: Record<string, unknown>;
}

/** Named material and look presets (SceneLibraryConfig from src/ui/gl/scene-presets.ts). */
export interface SetSceneLibraryMsg extends WsEnvelope {
  type: 'setSceneLibrary';
  config: Record<string, unknown>;
}

/** Abject-requested slab transform: tilt/float a window in the scene. */
export interface SetSurfaceTransformMsg extends WsEnvelope {
  type: 'setSurfaceTransform';
  surfaceId: string;
  rotation?: [number, number, number];
  z?: number;
}

/** A scene node a window slab can ride (see AttachSurfaceMsg). */
export interface SurfaceAttachTarget {
  scope: 'world' | 'window';
  /** World scope: the abject owning the world node. */
  ownerId?: string;
  /** Window scope: the host surface whose subtree holds the node. */
  surfaceId?: string;
  nodeId: string;
  /** px in the node's (scale-free) frame, added to the window centre. */
  offset?: [number, number, number];
}

/**
 * Attach a window slab (and its whole subtree) to a scene node, or detach
 * it (target null). While attached, the slab rides the node's world matrix
 * and renders through the camera that node renders with; `origin` is the
 * surface rect position at attach time, so later title-bar drags move the
 * window relative to its anchor. Retained and replayed on reconnect.
 */
export interface AttachSurfaceMsg extends WsEnvelope {
  type: 'attachSurface';
  surfaceId: string;
  target: SurfaceAttachTarget | null;
  origin?: { x: number; y: number };
}

export interface ReadyMsg extends WsEnvelope {
  type: 'ready';
}

/**
 * Sent by the client (debounced) when its viewport changes size, so
 * display-sized chrome (the sidebar dock) can follow without polling.
 */
export interface DisplayResizedMsg extends WsEnvelope {
  type: 'displayResized';
  width: number;
  height: number;
  /**
   * The client is a phone looking at the desktop through a camera: its
   * viewport never sizes the desktop (the backend keeps a desktop's size).
   */
  mobile?: boolean;
}

// =============================================================================
// Auth messages (client -> server)
// =============================================================================

export interface AuthLoginMsg extends WsEnvelope {
  type: 'auth';
  username: string;
  password: string;
}

export interface AuthTokenMsg extends WsEnvelope {
  type: 'auth';
  token: string;
}

export interface FontMetricsMsg extends WsEnvelope {
  type: 'fontMetrics';
  /** Keyed by CSS font string, then by character → pixel width */
  metrics: Record<string, Record<string, number>>;
}

/** P3: client-side diagnostic report (silent input drop at a known gate). */
export interface ClientDiagnosticMsg extends WsEnvelope {
  type: 'clientDiagnostic';
  /** Which drop gate fired, e.g. 'proxy-input', 'proxy-beforeinput', 'proxy-delta'. */
  gate: string;
  detail: string;
}

/** P7: the mobile client reports the user's explicit surface selection
 * (e.g. an Exposé pick) so backend focus stays in agreement with it. */
export interface FrontendFocusMsg extends WsEnvelope {
  type: 'frontendFocus';
  surfaceId: string;
  /** Also bring the window to the front (the desktop Exposé pick). */
  raise?: boolean;
}

/**
 * The client re-allocated these surfaces at a new device pixel ratio (zoom,
 * a move to another display, entering or leaving mobile mode). A
 * re-allocated surface holds only its old pixels, scaled, so the backend
 * replays each one's retained draw log to this client.
 */
export interface RepaintSurfacesMsg extends WsEnvelope {
  type: 'repaintSurfaces';
  surfaceIds: string[];
}

/** P6: client handshake — identifies which bundle is running. */
export interface HelloMsg extends WsEnvelope {
  type: 'hello';
  client: {
    bundle: string;
    userAgent: string;
    /** A phone (see DisplayResizedMsg.mobile). Absent on older bundles: treated as a desktop. */
    mobile?: boolean;
    /** Video support. Absent on older bundles: they get every packet, on the main channel. */
    video?: {
      /** It answers packets that carry a `seq` with VideoAckMsg. */
      acks: boolean;
      /** Its transport takes video on a channel of its own. */
      channel: boolean;
    };
  };
}

/**
 * Global keyboard shortcut intercept. The frontend pulls a small set of
 * known combos (currently ⌘K / Ctrl-K) out of the regular keydown stream
 * and sends them here so they aren't swallowed by whichever widget happens
 * to hold focus.
 */
export interface AudioEventMsg extends WsEnvelope {
  type: 'audioEvent';
  playbackId: string;
  event: 'ended' | 'error';
  error?: string;
}

/**
 * Video element state change on the client, routed to the owning video
 * widget. 'meta' carries duration and intrinsic size after loadedmetadata;
 * 'time' is a throttled currentTime tick that drives the seek bar.
 */
export interface VideoEventMsg extends WsEnvelope {
  type: 'videoEvent';
  videoId: string;
  event: 'playing' | 'paused' | 'ended' | 'error' | 'meta' | 'time';
  error?: string;
  duration?: number;
  currentTime?: number;
  width?: number;
  height?: number;
}

export interface MediaCaptureReplyMsg extends WsEnvelope {
  type: 'mediaCaptureReply';
  requestId: string;
  streamId?: string;
  tracks?: Array<{ id: string; kind: string; label: string }>;
  error?: string;
}

export interface MediaCaptureFrameReplyMsg extends WsEnvelope {
  type: 'mediaCaptureFrameReply';
  requestId: string;
  base64?: string;
  width?: number;
  height?: number;
  error?: string;
}

export interface MediaRecordingCompleteMsg extends WsEnvelope {
  type: 'mediaRecordingComplete';
  recordingId: string;
  base64?: string;
  mimeType?: string;
  durationMs?: number;
  error?: string;
}

export interface SpeechSpeakReplyMsg extends WsEnvelope {
  type: 'speechSpeakReply';
  requestId: string;
  /** True once the utterance began playing on the client. */
  spoken?: boolean;
  error?: string;
}

export interface SpeechRecognizeReplyMsg extends WsEnvelope {
  type: 'speechRecognizeReply';
  requestId: string;
  /** Final transcript when the browser's Web Speech API handled recognition. */
  text?: string;
  /** Recorded mic audio (base64) when the browser lacks SpeechRecognition. */
  audioBase64?: string;
  mimeType?: string;
  error?: string;
}

export interface SpeechVoicesReplyMsg extends WsEnvelope {
  type: 'speechVoicesReply';
  requestId: string;
  voices: string[];
}

export interface GlobalShortcutMsg extends WsEnvelope {
  type: 'globalShortcut';
  combo: 'commandPalette' | 'windowSwitcher';
}

/**
 * End-to-end flow control: the client acks processed wire frames (cumulative
 * count, throttled to one ack per animation frame). The backend stops
 * flushing to a client whose unacked frame count crosses the high-water mark
 * and coalesces queued surface repaints until credit returns — so a slow or
 * backgrounded client sees the latest state when it catches up instead of a
 * backlog of stale frames.
 */
export interface FrameAckMsg extends WsEnvelope {
  type: 'frameAck';
  /** Total wire frames this client has processed on this connection. */
  n: number;
}

/**
 * The client has taken these video packets (ViewerVideoChunkMsg.seq). One
 * whose decoder is full waits, so a slow decoder counts like a slow link.
 */
export interface VideoAckMsg extends WsEnvelope {
  type: 'videoAck';
  seqs: number[];
}

/** The answer to VideoProbeMsg: each codec string, and whether it decodes here. */
export interface VideoDecodesMsg extends WsEnvelope {
  type: 'videoDecodes';
  codecs: Record<string, boolean>;
}

/**
 * A draw command referenced an `abx:sha256:` image the client no longer has
 * cached (eviction). The backend re-sends the ImageBlobMsg.
 */
export interface NeedBlobMsg extends WsEnvelope {
  type: 'needBlob';
  hash: string;
}

/**
 * A file uploaded from the client (via picker or drag-drop), delivered as one
 * or more base64 chunks. The backend reassembles chunks keyed by `uploadId`
 * and, once complete, hands the full file to the object owning `surfaceId`.
 */
export interface FileUploadMsg extends WsEnvelope {
  type: 'fileUpload';
  surfaceId: string;
  uploadId: string;
  name: string;
  mimeType: string;
  /** Base64 of this chunk. */
  base64: string;
  chunkIndex: number;
  chunkCount: number;
  /**
   * When true, the assembled file is delivered to the surface's currently
   * focused child widget (e.g. an image pasted into a text input) rather than
   * to the surface owner. Lets widgets accept pasted images generically.
   */
  toFocusedWidget?: boolean;
}

export type FrontendToBackendMsg =
  | InputMsg
  | FrameAckMsg
  | VideoAckMsg
  | VideoDecodesMsg
  | NeedBlobMsg
  | FileUploadMsg
  | CloseWindowMsg
  | EndWindowDragMsg
  | NodeDragMsg
  | RaiseWorldNodeMsg
  | CameraChangeMsg
  | MeasureTextReplyMsg
  | DisplayInfoReplyMsg
  | SceneInfoReplyMsg
  | CaptureSurfaceReplyMsg
  | CaptureDesktopReplyMsg
  | SurfaceCreatedMsg
  | ReadyMsg
  | DisplayResizedMsg
  | FontMetricsMsg
  | ClientDiagnosticMsg
  | FrontendFocusMsg
  | RepaintSurfacesMsg
  | HelloMsg
  | GlobalShortcutMsg
  | AudioEventMsg
  | VideoEventMsg
  | MediaCaptureReplyMsg
  | MediaCaptureFrameReplyMsg
  | MediaRecordingCompleteMsg
  | SpeechSpeakReplyMsg
  | SpeechRecognizeReplyMsg
  | SpeechVoicesReplyMsg
  | AuthLoginMsg
  | AuthTokenMsg;

export type WsMessage = BackendToFrontendMsg | FrontendToBackendMsg;
