// Détection de pose locale avec MediaPipe Pose Landmarker.
// Les frames vidéo sont traitées dans le navigateur et ne sont jamais téléversées.
// Import paresseux : MediaPipe ne doit pas bloquer le chargement de l'app
// (bouton Google, état de connexion) si le CDN est lent ou injoignable.
// Version 0.10.21 : la 0.10.22 n'a jamais été publiée sur npm.
const MEDIAPIPE = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21";
let PoseLandmarker, FilesetResolver;
async function loadMediaPipe() {
  if (!PoseLandmarker) {
    ({ PoseLandmarker, FilesetResolver } = await import(`${MEDIAPIPE}/vision_bundle.mjs`));
  }
}

const WASM = `${MEDIAPIPE}/wasm`;
const MODEL = "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

export class PushupCounter {
  constructor({ onCount, onStatus }) {
    this.onCount = onCount;
    this.onStatus = onStatus;
    this.landmarker = null;
    this.stream = null;
    this.video = null;
    this.canvas = null;
    this.ctx = null;
    this.running = false;
    this.stopped = false;
    this.count = 0;
    this.phase = "up";
    this.lowFrames = 0;
    this.highFrames = 0;
    this.lastRepAt = 0;
    this.raf = 0;
    this.lastVideoTime = -1;
  }

  // Si l'utilisateur ferme la fenêtre pendant le chargement, tout est libéré.
  checkStopped() {
    if (!this.stopped) return;
    this.stop();
    throw new Error("Caméra arrêtée.");
  }

  async start(video, canvas) {
    this.video = video;
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onStatus("Demande d'accès à la caméra…");
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: "user", width: { ideal: 960 }, height: { ideal: 540 } }
    });
    this.checkStopped();
    video.srcObject = this.stream;
    await new Promise((resolve, reject) => {
      video.onloadedmetadata = resolve;
      video.onerror = () => reject(new Error("Impossible de lire la caméra."));
      setTimeout(() => reject(new Error("La caméra met trop de temps à démarrer.")), 12000);
    });
    this.checkStopped();
    await video.play();
    this.onStatus("Chargement du modèle de détection…");
    await this.loadModel();
    this.checkStopped();
    this.running = true;
    this.onStatus("Place-toi de profil, corps visible.");
    this.loop();
  }

  async loadModel() {
    const options = delegate => ({
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: "VIDEO",
      numPoses: 1,
      minPoseDetectionConfidence: 0.55,
      minPosePresenceConfidence: 0.55,
      minTrackingConfidence: 0.55
    });
    try {
      await loadMediaPipe();
      const vision = await FilesetResolver.forVisionTasks(WASM);
      try {
        this.landmarker = await PoseLandmarker.createFromOptions(vision, options("GPU"));
      } catch (e) {
        // Certains appareils refusent le mode GPU : on repasse sur le processeur.
        this.landmarker = await PoseLandmarker.createFromOptions(vision, options("CPU"));
      }
    } catch (e) {
      console.error("Chargement de la détection impossible", e);
      throw new Error("Impossible de charger la détection. Vérifie ta connexion puis réessaie.");
    }
  }

  loop = () => {
    if (!this.running) return;
    if (this.video && this.video.readyState >= 2 && this.video.currentTime !== this.lastVideoTime) {
      this.lastVideoTime = this.video.currentTime;
      const now = performance.now();
      try {
        const result = this.landmarker.detectForVideo(this.video, now);
        this.draw(result);
        this.process(result, now);
      } catch (e) {
        this.onStatus("Détection en cours…");
      }
    }
    this.raf = requestAnimationFrame(this.loop);
  };

  // Landmarks MediaPipe: 11/12 épaules, 13/14 coudes, 15/16 poignets, 23/24 hanches.
  process(result, now) {
    const pose = result.landmarks?.[0];
    if (!pose) {
      this.onStatus("Corps non détecté — recule légèrement.");
      this.lowFrames = this.highFrames = 0;
      return;
    }
    // Profil : le côté le plus visible est utilisé.
    const candidates = [[11,13,15,23],[12,14,16,24]];
    let chosen = candidates[0], score = 0;
    for (const c of candidates) {
      const s = Math.min(...c.map(i => pose[i]?.visibility ?? 0));
      if (s > score) { score = s; chosen = c; }
    }
    const [si, ei, wi, hi] = chosen;
    const points=[pose[si], pose[ei], pose[wi], pose[hi]];
    if (points.some(p => !p || (p.visibility ?? 0) < .48)) {
      this.onStatus("Épaules, coudes et poignets doivent rester visibles.");
      return;
    }
    // MediaPipe donne x et y entre 0 et 1 : on rétablit les proportions de l'image,
    // sinon les angles sont faussés quand le téléphone est en portrait.
    const ratio = (this.video?.videoWidth / this.video?.videoHeight) || 1;
    const [shoulder,elbow,wrist,hip] = points.map(p => ({ x: p.x*ratio, y: p.y }));
    const angle = this.angle(shoulder, elbow, wrist);
    const rawSlope = Math.abs(Math.atan2(hip.y-shoulder.y, hip.x-shoulder.x) * 180/Math.PI);
    const bodySlope = Math.min(rawSlope, Math.abs(180-rawSlope));
    // Filtre de qualité : l'angle du coude et la ligne épaule-hanche sont évalués.
    if (!Number.isFinite(angle) || bodySlope > 55) {
      this.onStatus("Place-toi de profil et garde le corps aligné.");
      return;
    }
    if (this.phase === "up") {
      this.onStatus("Position haute détectée — descends de façon contrôlée.");
      if (angle < 105) {
        this.lowFrames++;
        if (this.lowFrames >= 3) {
          this.phase = "down";
          this.highFrames = 0;
          this.onStatus("Descente détectée — remonte.");
        }
      } else this.lowFrames = 0;
    } else {
      this.onStatus("Remonte jusqu'à la position haute.");
      if (angle > 150) {
        this.highFrames++;
        if (this.highFrames >= 3 && now - this.lastRepAt > 650) {
          this.count++;
          this.lastRepAt = now;
          this.phase = "up";
          this.lowFrames = 0;
          this.highFrames = 0;
          this.onCount(this.count);
          this.onStatus("Pompe reconnue !");
        }
      } else this.highFrames = 0;
    }
  }

  angle(a,b,c) {
    const ab=[a.x-b.x,a.y-b.y], cb=[c.x-b.x,c.y-b.y];
    const dot=ab[0]*cb[0]+ab[1]*cb[1];
    const mag=Math.hypot(...ab)*Math.hypot(...cb);
    if (!mag) return NaN;
    return Math.acos(Math.max(-1,Math.min(1,dot/mag))) * 180/Math.PI;
  }

  draw(result) {
    const w=this.video.videoWidth, h=this.video.videoHeight;
    if (!w || !h) return;
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width=w; this.canvas.height=h; }
    const ctx=this.ctx; ctx.clearRect(0,0,w,h);
    const pose=result.landmarks?.[0]; if (!pose) return;
    const links=[[11,12],[11,13],[13,15],[12,14],[14,16],[11,23],[12,24],[23,24],[23,25],[25,27],[24,26],[26,28]];
    ctx.lineWidth=Math.max(3,w/240); ctx.strokeStyle="#b7ff35"; ctx.fillStyle="#a78bfa";
    for (const [a,b] of links) {
      const p=pose[a],q=pose[b]; if ((p.visibility??0)<.4||(q.visibility??0)<.4) continue;
      ctx.beginPath();ctx.moveTo(p.x*w,p.y*h);ctx.lineTo(q.x*w,q.y*h);ctx.stroke();
    }
    for (const p of pose) if ((p.visibility??0)>.5) {
      ctx.beginPath();ctx.arc(p.x*w,p.y*h,Math.max(3,w/180),0,Math.PI*2);ctx.fill();
    }
  }

  stop() {
    this.running=false;
    this.stopped=true;
    cancelAnimationFrame(this.raf);
    if (this.stream) this.stream.getTracks().forEach(t=>t.stop());
    if (this.video) { this.video.pause(); this.video.srcObject=null; }
    if (this.landmarker) { this.landmarker.close(); this.landmarker=null; }
    if (this.ctx && this.canvas) this.ctx.clearRect(0,0,this.canvas.width,this.canvas.height);
  }
}
