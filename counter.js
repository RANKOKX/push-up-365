// Compteur de pompes par caméra. Tout est analysé dans le navigateur,
// aucune image n'est envoyée ni enregistrée.
//
// Ne jamais importer MediaPipe en haut de ce fichier : un CDN lent bloquerait
// toute l'app (bouton Google, état de connexion). Il est chargé à l'ouverture de la caméra.

const MEDIAPIPE = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21";
const GOOGLE = "https://storage.googleapis.com/mediapipe-models/pose_landmarker";
const MODELS = {
  // Modèle officiel de Google (licence Apache 2.0), hébergé avec l'app pour ne dépendre d'aucun autre site.
  full: new URL("./assets/pose_landmarker_full.task", import.meta.url).href,
  "full en ligne": `${GOOGLE}/pose_landmarker_full/float16/1/pose_landmarker_full.task`,
  lite: `${GOOGLE}/pose_landmarker_lite/float16/1/pose_landmarker_lite.task` // plus léger, pour les appareils lents
};
const INPUT_SIZE = 640;   // plus grand côté de l'image analysée
const SLOW_MS = 110;      // au-delà, on passe au modèle léger

// ---------- Moteur de détection, gardé en mémoire entre deux séances ----------
let engine = null, enginePromise = null;

async function createEngine(model, delegate) {
  const { PoseLandmarker, FilesetResolver } = await import(`${MEDIAPIPE}/vision_bundle.mjs`);
  const vision = await FilesetResolver.forVisionTasks(`${MEDIAPIPE}/wasm`);
  const landmarker = await PoseLandmarker.createFromOptions(vision, {
    baseOptions: { modelAssetPath: MODELS[model], delegate },
    // Canvas fourni par nous : sur certains iPhone, celui que MediaPipe crée seul ne marche pas.
    canvas: document.createElement("canvas"),
    runningMode: "VIDEO",
    numPoses: 1,
    minPoseDetectionConfidence: 0.4,
    minPosePresenceConfidence: 0.4,
    minTrackingConfidence: 0.4
  });
  return { landmarker, model, delegate };
}

// Le processeur (CPU) d'abord : même résultat sur tous les téléphones.
// Le mode GPU de MediaPipe donne des résultats faux sur certains iPhone.
async function buildEngine(attempts) {
  let error;
  for (const [model, delegate] of attempts) {
    try { return await createEngine(model, delegate); }
    catch (e) { error = e; console.warn(`Détection ${model}/${delegate} impossible`, e); }
  }
  throw error;
}

function loadEngine() {
  if (engine) return Promise.resolve(engine);
  enginePromise ||= buildEngine([["full", "CPU"], ["full en ligne", "CPU"], ["lite", "CPU"], ["lite", "GPU"]])
    .then(e => (engine = e))
    .catch(() => { throw new Error("Impossible de charger la détection. Vérifie ta connexion puis réessaie."); })
    .finally(() => { enginePromise = null; });
  return enginePromise;
}

// ---------- Comptage haut → bas → haut ----------
// Signal suivi : hauteur des épaules au-dessus des mains, à l'image. Il reste net de face,
// de profil et de trois quarts, contrairement à l'angle du coude seul.
const DOWN = 0.68;        // en bas : la hauteur passe sous 68 % de la position haute
const RETURN = 0.75;      // remontée : 75 % du chemin refait
const MIN_DOWN_MS = 90;   // évite les fausses descentes d'une seule image
const MIN_REP_MS = 450;   // une pompe plus rapide n'est pas crédible
const PLANTED = 1.2;      // mouvement maximal de la main la plus stable, par rapport aux épaules
const SHOULDERS = [11, 12], ELBOWS = [13, 14], WRISTS = [15, 16], HIPS = [23, 24];
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

export class RepDetector {
  constructor() { this.count = 0; this.reset(); }

  reset() {
    this.phase = "search"; // search → up → down → up (+1)
    this.h = null; this.peak = 0; this.low = 0; this.arm = 0; this.lastT = 0;
    this.upSince = 0; this.downSince = 0; this.peakT = 0; this.lostSince = 0; this.track = [];
  }

  // pose : 33 points MediaPipe (0 à 1), ratio : largeur / hauteur de l'image, t : ms.
  update(pose, ratio, t) {
    const at = i => ({ x: pose[i].x * ratio, y: pose[i].y, v: pose[i].visibility ?? 1 });
    const S = SHOULDERS.map(at), E = ELBOWS.map(at), W = WRISTS.map(at), H = HIPS.map(at);
    const dt = this.lastT ? t - this.lastT : 33;
    if (dt > 1200) this.reset();
    this.lastT = t;

    // Le bras le plus visible pèse le plus ; l'autre est souvent caché de profil.
    const vis = [0, 1].map(i => Math.min(S[i].v, E[i].v, W[i].v)), best = Math.max(...vis);
    if (Math.max(S[0].v, S[1].v) < 0.5 || best < 0.12) return this.lost(t, "arms");
    const k = vis.map(v => (v > best * 0.5 ? v * v : 0)), mix = f => (k[0] * f(0) + k[1] * f(1)) / (k[0] + k[1]);
    const shoulderY = mix(i => S[i].y), wristY = mix(i => W[i].y);
    const arm = mix(i => dist(S[i], E[i]) + dist(E[i], W[i]));

    // Debout ou assis : le buste est vertical, les hanches sont nettement sous les épaules.
    const side = H[0].v >= H[1].v ? 0 : 1, torso = dist(H[side], S[side]);
    if (H[side].v > 0.6 && torso > arm * 0.6 && H[side].y - S[side].y > torso * 0.8) return this.lost(t, "standing");
    this.lostSince = 0;

    // Longueur de bras vue par la caméra : elle sert d'échelle, quelle que soit la distance.
    this.arm = this.arm ? Math.max(arm, this.arm + (arm - this.arm) * Math.min(1, dt / 3000)) : arm;
    const raw = (wristY - shoulderY) / this.arm;
    this.h = this.h === null ? raw : this.h + (raw - this.h) * (1 - Math.exp(-dt / 55));
    this.track.push({ t, sy: shoulderY, w: W });
    while (this.track.length > 2 && t - this.track[0].t > 8000) this.track.shift();

    if (this.phase === "search") {
      if (this.h > 0.55) {
        this.upSince ||= t;
        if (t - this.upSince > 200) { this.phase = "up"; this.peak = this.h; this.peakT = t; }
      } else this.upSince = 0;
    } else if (this.phase === "up") {
      if (this.h >= this.peak) { this.peak = this.h; this.peakT = t; }
      if (this.h < this.peak * DOWN) {
        this.downSince ||= t;
        if (t - this.downSince >= MIN_DOWN_MS) { this.phase = "down"; this.low = this.h; }
      } else this.downSince = 0;
    } else {
      this.low = Math.min(this.low, this.h);
      if (this.h > this.low + (this.peak - this.low) * RETURN) {
        const valid = t - this.peakT >= MIN_REP_MS && this.handsPlanted();
        this.phase = "up"; this.downSince = 0; this.peak = this.h; this.peakT = t;
        if (valid) { this.count++; return this.state(true); }
      }
    }
    return this.state(false);
  }

  // Dans une pompe, les épaules bougent et les mains restent au sol. Dans un squat ou en
  // se relevant, les mains bougent avec le corps. On garde la main la plus stable des deux.
  handsPlanted() {
    const pts = this.track.filter(p => p.t >= this.peakT);
    const range = f => {
      const v = pts.map(f).sort((x, y) => x - y);
      return v[Math.floor((v.length - 1) * 0.92)] - v[Math.ceil((v.length - 1) * 0.08)];
    };
    const hand = i => Math.hypot(range(p => p.w[i].x), range(p => p.w[i].y));
    return Math.min(hand(0), hand(1)) < range(p => p.sy) * PLANTED;
  }

  // Corps perdu : on garde le compte, et la position repart de zéro après 0,7 s.
  lost(t, issue) {
    this.lostSince ||= t;
    if (t - this.lostSince > 700) { const since = this.lostSince; this.reset(); this.lostSince = since; }
    return { rep: false, issue, phase: this.phase, depth: 0 };
  }

  state(rep) {
    // depth : 0 bras tendus, 1 assez bas pour que la pompe compte.
    const depth = this.peak ? (this.peak - this.h) / (this.peak * (1 - DOWN)) : 0;
    return { rep, issue: null, phase: this.phase, depth: Math.max(0, Math.min(1, depth)) };
  }
}

// ---------- Caméra ----------
const MESSAGES = {
  nobody: "Place-toi devant la caméra, en position de pompe.",
  arms: "Recule un peu : épaules et mains doivent être dans l'image.",
  standing: "Mets-toi en position de pompe, mains au sol.",
  search: "Tends les bras pour commencer.",
  up: "Prêt. Descends.",
  lower: "Descends encore.",
  down: "Assez bas, remonte."
};
const LINKS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24]];

export class PushupCounter {
  // onCount(total) à chaque pompe, onStatus(texte, type), onFrame({ phase, depth, issue, fps, model })
  constructor({ onCount, onStatus, onFrame }) {
    Object.assign(this, { onCount, onStatus, onFrame });
    this.detector = new RepDetector();
    this.count = 0;
    this.running = false; this.stopped = false;
    this.lastRun = 0; this.lastVideoTime = -1; this.raf = 0;
    this.times = []; this.fps = 0; this.errors = 0; this.status = ""; this.statusAt = 0;
  }

  // Si l'utilisateur ferme la fenêtre pendant le chargement, tout est libéré.
  checkStopped() {
    if (!this.stopped) return;
    this.stop();
    throw new Error("Caméra arrêtée.");
  }

  async start(video, canvas) {
    this.video = video; this.canvas = canvas; this.ctx = canvas.getContext("2d");
    const loading = loadEngine(); // en parallèle de la demande d'autorisation
    loading.catch(() => {});
    this.setStatus("Autorise l'accès à la caméra…", "wait", true);
    // 4:3 : tout le capteur est utilisé, le champ de vision est plus large qu'en 16:9.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } }
    });
    this.checkStopped();
    video.srcObject = this.stream;
    if (video.readyState < 1) await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("Impossible de lire la caméra."));
      setTimeout(() => reject(new Error("La caméra met trop de temps à démarrer.")), 12000);
    });
    this.checkStopped();
    await video.play();
    this.setStatus("Chargement de la détection…", "wait", true);
    this.engine = await loading;
    this.checkStopped();
    this.input = document.createElement("canvas");
    this.inputCtx = this.input.getContext("2d");
    this.running = true;
    this.loop();
  }

  // Le dernier +1 était une erreur.
  undo() { if (this.count) this.count--; return this.count; }

  loop = () => {
    if (!this.running) return;
    this.raf = requestAnimationFrame(this.loop);
    const now = performance.now(), v = this.video;
    if (v.readyState < 2 || !v.videoWidth) return;
    // Sur certains iPhone, currentTime se fige alors que l'image avance : on analyse quand même.
    if (v.currentTime === this.lastVideoTime && now - this.lastRun < 200) return;
    this.lastVideoTime = v.currentTime;
    if (this.lastRun) this.fps += (1000 / Math.max(1, now - this.lastRun) - this.fps) * 0.1;
    this.lastRun = now;
    this.analyse(now);
  };

  analyse(now) {
    const v = this.video, scale = Math.min(1, INPUT_SIZE / Math.max(v.videoWidth, v.videoHeight));
    const w = Math.round(v.videoWidth * scale), h = Math.round(v.videoHeight * scale);
    for (const c of [this.input, this.canvas]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    let pose;
    try {
      this.inputCtx.drawImage(v, 0, 0, w, h);
      pose = this.engine.landmarker.detectForVideo(this.input, now).landmarks?.[0];
      this.errors = 0;
    } catch (e) {
      if (++this.errors === 1) console.error("Analyse impossible", e);
      if (this.errors === 8) this.replaceEngine([["lite", this.engine.delegate === "CPU" ? "GPU" : "CPU"], ["full", "CPU"]]);
      return;
    }
    this.checkSpeed(performance.now() - now);
    const s = pose ? this.detector.update(pose, w / h, now) : this.detector.lost(now, "nobody");
    this.draw(pose, s, w, h);
    if (s.rep) { this.count++; this.onCount(this.count); }
    this.onFrame({ ...s, fps: this.fps, model: `${this.engine.model} ${this.engine.delegate}` });
    if (s.rep) this.setStatus("Pompe comptée !", "good", true);
    else if (s.issue) this.setStatus(MESSAGES[s.issue], "warn");
    else if (s.phase === "up" && s.depth > 0.4) this.setStatus(MESSAGES.lower, "go");
    else this.setStatus(MESSAGES[s.phase], s.phase === "down" ? "good" : "go");
  }

  // Message stable : il reste au moins une demi-seconde à l'écran.
  setStatus(text, type, force = false) {
    const now = performance.now();
    if (text === this.status || (!force && now - this.statusAt < 500)) return;
    this.status = text; this.statusAt = now;
    this.onStatus(text, type);
  }

  checkSpeed(ms) {
    if (this.engine.model === "lite" || this.swapping) return;
    this.times.push(ms);
    if (this.times.length < 30) return;
    const median = this.times.slice(5).sort((a, b) => a - b)[12];
    this.times = [];
    if (median > SLOW_MS) this.replaceEngine([["lite", "CPU"]]);
  }

  async replaceEngine(attempts) {
    if (this.swapping) return;
    this.swapping = true;
    const old = this.engine;
    try {
      const next = await buildEngine(attempts);
      engine = next; this.engine = next;
      old.landmarker.close();
    } catch {
      if (this.errors) this.setStatus("La détection s'est arrêtée. Ferme puis rouvre la caméra.", "warn", true);
    }
    this.errors = 0; this.swapping = false;
  }

  draw(pose, s, w, h) {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, w, h);
    if (!pose) return;
    const color = s.issue ? "#8fa396" : s.phase === "down" ? "#b7ff35" : "#a78bfa";
    const seen = i => (pose[i].visibility ?? 0) > 0.3;
    ctx.lineCap = "round"; ctx.lineWidth = Math.max(4, w / 90); ctx.strokeStyle = color;
    for (const [a, b] of LINKS) {
      if (!seen(a) || !seen(b)) continue;
      ctx.beginPath(); ctx.moveTo(pose[a].x * w, pose[a].y * h); ctx.lineTo(pose[b].x * w, pose[b].y * h); ctx.stroke();
    }
    ctx.fillStyle = "#f4f7f3";
    for (const i of [...SHOULDERS, ...ELBOWS, ...WRISTS]) if (seen(i)) {
      ctx.beginPath(); ctx.arc(pose[i].x * w, pose[i].y * h, Math.max(4, w / 80), 0, Math.PI * 2); ctx.fill();
    }
  }

  // iOS peut couper la caméra quand l'app passe en arrière-plan.
  get cameraAlive() { return !!this.stream?.getVideoTracks().some(t => t.readyState === "live"); }

  stop() {
    this.running = false; this.stopped = true;
    cancelAnimationFrame(this.raf);
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
    if (this.video) { this.video.pause(); this.video.srcObject = null; }
    if (this.ctx) this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
