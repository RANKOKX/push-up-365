// Compteur de pompes par caméra. Tout est analysé dans le navigateur,
// aucune image n'est envoyée ni enregistrée.
//
// Ne jamais importer MediaPipe en haut de ce fichier : un CDN lent bloquerait
// toute l'app (bouton Google, état de connexion). Il est chargé à l'ouverture de la caméra.

// Version affichée à l'écran. À changer en même temps que APP_VERSION (app.js),
// les « ?v= » de index.html et app.js, et le cache de sw.js.
export const COUNTER_VERSION = 9;

const MEDIAPIPE = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21";
const GOOGLE = "https://storage.googleapis.com/mediapipe-models/pose_landmarker";
const MODELS = {
  // Modèle officiel de Google (licence Apache 2.0), hébergé avec l'app pour ne dépendre d'aucun autre site.
  full: new URL("./assets/pose_landmarker_full.task", import.meta.url).href,
  "full en ligne": `${GOOGLE}/pose_landmarker_full/float16/1/pose_landmarker_full.task`,
  lite: `${GOOGLE}/pose_landmarker_lite/float16/1/pose_landmarker_lite.task` // plus léger, pour les appareils lents
};
const INPUT_SIZE = 640;   // plus grand côté de l'image analysée
const SLOW_MS = 220;      // au-delà (moins de 5 images/s), modèle léger : il se trompe bien plus au ras du sol
const LOG_MS = 90000;     // durée gardée pour le fichier de diagnostic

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
    // Bas exprès : tête baissée, le modèle est peu sûr de lui et perdait le corps. Le compteur filtre ensuite.
    minPoseDetectionConfidence: 0.25,
    minPosePresenceConfidence: 0.25,
    minTrackingConfidence: 0.25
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
// Signal suivi : hauteur des épaules au-dessus des mains, à l'image, toujours comparée à
// la position haute qui précède la descente. Aucune longueur de bras n'entre dans ce calcul :
// de trois quarts, le bras paraît plus long en bas qu'en haut et faussait la remontée.
const DOWN = 0.78;        // en bas : la hauteur passe sous 78 %. Coude à 90° : 70 à 76 %. À 110° : 81 à 86 %
const RETURN = 0.68;      // remontée : 68 % du chemin refait
const ARMS_UP = 0.6;      // départ : bras tendus, donc pas en gainage sur les avant-bras
const SMOOTH_MS = 55;     // lissage du signal
const MIN_DOWN_MS = 90;   // évite les fausses descentes d'une seule image
const MIN_REP_MS = 450;   // une pompe plus rapide n'est pas crédible
const PLANTED = 1.5;      // mouvement maximal de la main la plus stable, par rapport aux épaules
const HAND_CUT = 0.25;    // part des positions de main ignorée de chaque côté
const FEET = 0.45;        // en pompe, rien n'est plus bas que les mains ; debout, les pieds le sont
const HOLD_MS = 2500;     // corps perdu : la pompe en cours est gardée pendant ce temps
const TOP_WINDOW_MS = 5000;

// ---------- Genoux au sol ----------
// Bras tendus, on regarde les jambes. Sur les pieds : genoux en l'air, chevilles plus bas que les genoux,
// jambe droite. À genoux : genoux au niveau des mains, chevilles à la même hauteur ou au-dessus, jambe pliée.
// Mesures en longueurs de bras ; poids réglés sur 16 personnes en 3D et sur de vraies vidéos de pompes.
const KNEE = [-15.9, -5.3, 21.3, 12.7, 6.56]; // hauteur du bassin, hauteur du genou, cheville au-dessus du genou, jambe pliée, constante
const KNEE_MIN = 0.8;    // certitude exigée pour refuser une pompe : dans le doute, elle compte
const KNEE_STAY = 0.6;    // après un refus, tant que les genoux ne sont pas clairement décollés
const KNEE_TOP = 0.86;    // jambes lues seulement en haut de la pompe : en bas, le buste les cache
const KNEE_SEEN = 0.1;    // genoux moins visibles que ça : on ne juge pas
const KNEES_DOWN = "genoux au sol";
const KNEE_MS = 3000;     // durée regardée avant chaque pompe
const SHOULDERS = [11, 12], ELBOWS = [13, 14], WRISTS = [15, 16], HIPS = [23, 24], KNEES = [25, 26], ANKLES = [27, 28];
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const quantile = (values, q) => {
  const v = [...values].sort((x, y) => x - y);
  return v[Math.min(v.length - 1, Math.max(0, Math.round((v.length - 1) * q)))];
};

export class RepDetector {
  constructor() { this.count = 0; this.kneeCount = 0; this.reject = ""; this.reset(); }

  reset() {
    this.phase = "search"; // search → up → down → up (+1)
    this.height = null; this.arm = 0; this.lastT = 0; this.lostSince = 0; this.standing = 0;
    this.weights = null; this.raw = []; this.arms = []; this.track = []; this.legs = []; this.repT = 0; this.onKnees = false;
    this.startSearch();
  }

  startSearch() { this.phase = "search"; this.upSince = 0; this.tops = []; this.top = 0; }

  startUp(t) {
    this.phase = "up"; this.tops = [{ t, y: this.height }]; this.top = this.height;
    this.topT = t; this.downSince = 0; this.dip = 1;
  }

  // Hauteur et position haute, en longueurs de bras (pour le diagnostic).
  get h() { return this.arm && this.height !== null ? this.height / this.arm : null; }
  get peak() { return this.arm ? this.top / this.arm : 0; }

  // pose : 33 points MediaPipe (0 à 1), ratio : largeur / hauteur de l'image, t : ms.
  update(pose, ratio, t) {
    const at = i => ({ x: pose[i].x * ratio, y: pose[i].y, v: pose[i].visibility ?? 1 });
    const S = SHOULDERS.map(at), E = ELBOWS.map(at), W = WRISTS.map(at), H = HIPS.map(at), A = ANKLES.map(at);
    const vis = [0, 1].map(i => Math.min(S[i].v, W[i].v)), best = Math.max(...vis);
    if (best < 0.1) return this.lost(t, "arms");
    if (this.lastT && t - this.lastT > HOLD_MS) this.reset();
    const dt = this.lastT ? t - this.lastT : 33;
    this.lastT = t; this.lostSince = 0;

    // Le bras le plus visible pèse le plus. Le partage évolue lentement : pas de saut du signal.
    const share = vis[0] ** 2 / (vis[0] ** 2 + vis[1] ** 2);
    this.weights = this.weights === null ? share : this.weights + (share - this.weights) * (1 - Math.exp(-dt / 1000));
    const mix = f => this.weights * f(0) + (1 - this.weights) * f(1);
    const shoulderY = mix(i => S[i].y), wristY = mix(i => W[i].y);

    this.arms.push(mix(i => dist(S[i], E[i]) + dist(E[i], W[i])));
    if (this.arms.length > 60) this.arms.shift();
    this.arm = quantile(this.arms, 0.5);

    // Médiane de trois images contre les points aberrants, puis lissage court.
    this.raw.push(wristY - shoulderY);
    if (this.raw.length > 3) this.raw.shift();
    const y = dt < 90 ? quantile(this.raw, 0.5) : this.raw.at(-1);
    this.height = this.height === null ? y : this.height + (y - this.height) * (1 - Math.exp(-dt / SMOOTH_MS));
    this.track.push({ t, sy: shoulderY, w: W });
    while (this.track.length > 2 && t - this.track[0].t > 12000) this.track.shift();

    // Debout, accroupi ou assis : il faut que ça dure, une image isolée ne suffit pas.
    const feet = ((A[0].y + A[1].y) / 2 - wristY) / this.arm;
    const side = H[0].v >= H[1].v ? 0 : 1, torso = dist(H[side], S[side]);
    const upright = torso > this.arm * 0.6 && H[side].y - S[side].y > torso * 0.8;
    this.standing += ((upright && feet > FEET ? 1 : 0) - this.standing) * (1 - Math.exp(-dt / 400));
    if (this.standing > 0.7) { this.startSearch(); return this.state(false, "standing"); }

    this.readLegs(H, KNEES.map(at), A, wristY, ratio, t);
    const rep = this.step(t);
    return this.state(rep, null);
  }

  step(t) {
    const y = this.height;
    if (this.phase === "search") {
      if (y > this.arm * ARMS_UP && this.standing < 0.3) { this.upSince ||= t; if (t - this.upSince > 200) this.startUp(t); }
      else this.upSince = 0;
      return false;
    }
    if (this.phase === "up") {
      const r = y / this.top;
      if (r >= DOWN) {
        this.downSince = 0;
        // Position haute : valeur haute habituelle des dernières secondes, pas un pic isolé.
        this.tops.push({ t, y });
        while (this.tops.length > 1 && t - this.tops[0].t > TOP_WINDOW_MS) this.tops.shift();
        this.top = quantile(this.tops.map(p => p.y), 0.85);
        if (y >= this.top * 0.93) {
          if (this.dip < 0.88) this.reject = `pas assez bas (${Math.round((1 - this.dip) / (1 - DOWN) * 100)} %)`;
          this.topT = t; this.dip = 1;
        } else this.dip = Math.min(this.dip, r);
        if (y < this.arm * ARMS_UP * 0.6) this.startSearch();
      } else {
        this.downSince ||= t;
        if (t - this.downSince >= MIN_DOWN_MS) { this.phase = "down"; this.low = this.crest = y; this.lowT = this.crestT = t; }
      }
      return false;
    }
    // Phase « down »
    if (y <= this.low) { this.low = this.crest = y; this.lowT = this.crestT = t; }
    if (y > this.crest) { this.crest = y; this.crestT = t; }
    if (y >= this.low + (this.top - this.low) * RETURN) {
      let why = t - this.topT < MIN_REP_MS ? "trop rapide" : this.standing > 0.3 ? "debout" : this.handsPlanted() ? "" : "mains pas posées au sol";
      if (!why) { this.onKnees = this.kneesDown(t); if (this.onKnees) { why = KNEES_DOWN; this.kneeCount++; } }
      this.repT = t;
      this.startUp(t);
      if (why) { this.reject = why; return false; }
      this.reject = ""; this.count++;
      return true;
    }
    // Remontée incomplète puis nouvelle descente, ou pause en haut : on repart de là au lieu de rester bloqué.
    const climbed = this.crest - this.low;
    if (climbed > (this.top - this.low) * 0.35 && y < this.crest - climbed * 0.6 && t - this.crestT > 200) {
      this.reject = "remontée incomplète"; this.top = this.crest; this.topT = this.crestT; this.low = this.crest = y; this.lowT = this.crestT = t;
    } else if (y > this.arm * ARMS_UP && y > this.crest * 0.92 && t - this.lowT > 1500 && t - this.crestT > 700) {
      this.reject = "remontée incomplète"; this.startUp(t);
    }
    return false;
  }

  // Une note par image, bras tendus : positive si les genoux semblent au sol.
  readLegs(H, K, A, wristY, ratio, t) {
    while (this.legs.length && t - this.legs[0].t > KNEE_MS) this.legs.shift();
    if (this.phase !== "up" || this.height < this.top * KNEE_TOP) return;
    if (Math.max(K[0].v, K[1].v) < KNEE_SEEN) return;
    const w = K.map(k => k.v ** 2 + 1e-4), mean = P => ({ x: (P[0].x * w[0] + P[1].x * w[1]) / (w[0] + w[1]), y: (P[0].y * w[0] + P[1].y * w[1]) / (w[0] + w[1]) });
    const h = mean(H), k = mean(K), a = mean(A), up = p => clamp((wristY - p.y) / this.arm, -0.3, 1);
    if (k.x < 0 || k.x > ratio || k.y > 1.02) return;
    // De profil ou de trois quarts : de combien le genou passe sous la ligne hanche → cheville.
    const dx = a.x - h.x, dy = a.y - h.y, L2 = dx * dx + dy * dy + 1e-6;
    const long = Math.min(1, Math.sqrt(L2) / this.arm / 0.3);
    const f = [up(h), up(k), clamp((k.y - a.y) / this.arm, -0.3, 1), clamp((dx * (k.y - h.y) - dy * (k.x - h.x)) * dx / L2 / Math.sqrt(L2) * long, -0.3, 0.6)];
    this.legs.push({ t, f, z: KNEE.reduce((z, w, i) => z + w * (i < 4 ? f[i] : 1), 0) });
  }

  kneesDown(t) { return this.kneeling(t) >= (this.onKnees ? KNEE_STAY : KNEE_MIN); }

  // Certitude d'être à genoux, de 0 à 1. null : jambes pas assez visibles pour juger.
  kneeling(t) {
    const all = this.legs.filter(l => t - l.t <= KNEE_MS), last = all.filter(l => l.t >= this.repT);
    const seen = last.length >= 3 ? last : all; // les pieds ont pu bouger depuis la pompe d'avant
    return seen.length < 2 ? null : 1 / (1 + Math.exp(-quantile(seen.map(l => l.z), 0.5)));
  }

  // Dans une pompe, les épaules bougent et les mains restent au sol. En se relevant ou en
  // bougeant les bras, c'est l'inverse. On garde la main la plus stable des deux.
  handsPlanted() {
    const pts = this.track.filter(p => p.t >= this.topT);
    // Pour les mains, on regarde la moitié centrale des positions : un tremblement ne compte pas.
    const range = (f, cut) => { const v = pts.map(f); return quantile(v, 1 - cut) - quantile(v, cut); };
    const hand = i => Math.hypot(range(p => p.w[i].x, HAND_CUT), range(p => p.w[i].y, HAND_CUT));
    return Math.min(hand(0), hand(1)) < range(p => p.sy, 0.08) * PLANTED;
  }

  // Corps perdu un instant (souvent en bas de la pompe) : la pompe en cours est gardée.
  lost(t, issue) {
    this.lostSince ||= t;
    if (t - this.lostSince > HOLD_MS && this.phase !== "search") { const since = this.lostSince; this.reset(); this.lostSince = since; }
    return this.state(false, t - this.lostSince > 500 ? issue : null);
  }

  state(rep, issue) {
    const knees = this.phase === "search" ? null : this.kneeling(this.lastT);
    // depth : 0 bras tendus, 1 assez bas pour que la pompe compte.
    const depth = this.top && this.height !== null && this.phase !== "search" ? (1 - this.height / this.top) / (1 - DOWN) : 0;
    return { rep, issue, phase: this.phase, depth: Math.max(0, Math.min(1, depth)), percent: Math.round(depth * 100), h: this.h, peak: this.peak, standing: this.standing, reject: this.reject, knees, kneesDown: this.phase !== "search" && this.kneesDown(this.lastT), kneeCount: this.kneeCount };
  }
}

// ---------- Caméra ----------
const MESSAGES = {
  nobody: "Je ne te vois pas. Recule : tête, épaules et mains dans l'image.",
  arms: "Recule un peu : tête, épaules et mains dans l'image.",
  standing: "Mets-toi en position de pompe, mains au sol.",
  search: "Tends les bras pour commencer.",
  up: "Prêt. Descends.",
  knees: "Genoux au sol : décolle-les, jambes tendues.",
  refusedKnees: "Genoux au sol : pompe non comptée",
  lower: "Descends encore.",
  down: "Assez bas, remonte."
};
const LINKS = [[11, 12], [11, 13], [13, 15], [12, 14], [14, 16], [11, 23], [12, 24], [23, 24], [23, 25], [25, 27], [24, 26], [26, 28]];

export class PushupCounter {
  // onCount(total) à chaque pompe, onStatus(texte, type), onFrame(état du détecteur + fps, ms, model)
  constructor({ onCount, onStatus, onFrame }) {
    Object.assign(this, { onCount, onStatus, onFrame });
    this.detector = new RepDetector();
    this.count = 0;
    this.running = false; this.stopped = false;
    this.lastRun = 0; this.lastVideoTime = -1; this.raf = 0;
    this.times = []; this.fps = 0; this.errors = 0; this.status = ""; this.statusAt = 0;
    this.log = []; this.reject = ""; this.kneeCount = 0;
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
    this.ms = performance.now() - now;
    this.checkSpeed(this.ms);
    const s = pose ? this.detector.update(pose, w / h, now) : this.detector.lost(now, "nobody");
    this.draw(pose, s, w, h);
    if (s.rep) { this.count++; this.onCount(this.count); }
    this.record(now, pose, s, w, h);
    this.onFrame({ ...s, fps: this.fps, ms: this.ms, model: `${this.engine.model} ${this.engine.delegate}`, person: !!pose });
    const refused = s.reject && s.reject !== this.reject;
    this.reject = s.reject;
    const onKnees = s.kneeCount > this.kneeCount;
    this.kneeCount = s.kneeCount;
    if (s.rep) this.setStatus("Pompe comptée !", "good", true);
    else if (onKnees) { this.setStatus(MESSAGES.refusedKnees, "refused", true); this.statusAt += 1500; }
    else if (refused) { this.setStatus(`Pas comptée : ${s.reject}.`, "warn", true); this.statusAt += 900; }
    else if (s.issue) this.setStatus(MESSAGES[s.issue], "warn");
    else if (s.phase === "up" && s.kneesDown) this.setStatus(MESSAGES.knees, "warn");
    else if (s.phase === "up" && s.depth > 0.4) this.setStatus(MESSAGES.lower, "go");
    else this.setStatus(MESSAGES[s.phase], s.phase === "down" ? "good" : "go");
  }

  // Points du corps des 90 dernières secondes, sans aucune image : permet de rejouer le test.
  record(now, pose, s, w, h) {
    const last = this.log.at(-1);
    if (last && !s.rep && now - last.t < 60) return;
    const points = pose ? [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28].map(i => [i, +pose[i].x.toFixed(3), +pose[i].y.toFixed(3), +(pose[i].visibility ?? 1).toFixed(2)]) : null;
    this.log.push({ t: Math.round(now), rep: s.rep, phase: s.phase, issue: s.issue, h: s.h === null ? null : +s.h.toFixed(3), peak: +s.peak.toFixed(3), standing: +s.standing.toFixed(2), reject: s.reject, knees: s.knees === null ? null : +s.knees.toFixed(2), ms: Math.round(this.ms), size: [w, h], points });
    while (now - this.log[0].t > LOG_MS) this.log.shift();
  }

  report() {
    return JSON.stringify({ counter: COUNTER_VERSION, count: this.count, kneesRefused: this.kneeCount, fps: +this.fps.toFixed(1), model: this.engine ? `${this.engine.model} ${this.engine.delegate}` : null, video: [this.video?.videoWidth, this.video?.videoHeight], device: navigator.userAgent, frames: this.log });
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
      ctx.strokeStyle = s.kneesDown && b > 24 ? "#ffbf47" : color; // jambes en orange quand les genoux sont au sol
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
