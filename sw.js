const CACHE="pushup365-shell-v5";
// Détection caméra (environ 20 Mo) : gardée à part, elle n'est pas retéléchargée à chaque mise à jour.
const VISION="pushup365-vision-v1";
const SHELL=["./","./index.html","./style.css","./app.js","./firebase.js","./counter.js","./manifest.webmanifest","./assets/icon.svg"];
const isVision=url=>url.pathname.endsWith(".task")||(url.hostname==="cdn.jsdelivr.net"&&url.pathname.startsWith("/npm/@mediapipe/"));
self.addEventListener("install",event=>event.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL.map(u=>new Request(u,{cache:"reload"})))).then(()=>self.skipWaiting())));
self.addEventListener("activate",event=>event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE&&k!==VISION).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener("fetch",event=>{
  const url=new URL(event.request.url), vision=isVision(url);
  if(event.request.method!=="GET"||(url.origin!==location.origin&&!vision))return;
  event.respondWith(caches.match(event.request).then(cached=>cached||fetch(event.request).then(response=>{
    if(response.ok){const copy=response.clone();event.waitUntil(caches.open(vision?VISION:CACHE).then(c=>c.put(event.request,copy)).catch(()=>{}));}
    return response;
  }).catch(error=>{if(event.request.mode==="navigate")return caches.match("./index.html");throw error;})));
});
