const CACHE="pushup365-shell-v9-2";
// Détection caméra (environ 20 Mo) : gardée à part, elle n'est pas retéléchargée à chaque mise à jour.
const VISION="pushup365-vision-v1";
const SHELL=["./","./index.html","./style.css?v=9","./app.js?v=9","./counter.js?v=9","./firebase.js","./manifest.webmanifest","./assets/icon.svg"];
const isVision=url=>url.pathname.endsWith(".task")||(url.hostname==="cdn.jsdelivr.net"&&url.pathname.startsWith("/npm/@mediapipe/"));
self.addEventListener("install",event=>event.waitUntil(caches.open(CACHE).then(c=>c.addAll(SHELL.map(u=>new Request(u,{cache:"reload"})))).then(()=>self.skipWaiting())));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
  const old=(await caches.keys()).filter(k=>k!==CACHE&&k!==VISION);
  await Promise.all(old.map(k=>caches.delete(k)));
  await self.clients.claim();
  // Les versions 1 à 5 servaient toujours l'ancien cache d'abord : on recharge la page une fois.
  for(const client of await self.clients.matchAll({type:"window"}))client.postMessage({version:9});
  if(old.some(k=>/-v[1-5]$/.test(k)))for(const client of await self.clients.matchAll({type:"window"}))client.navigate(client.url).catch(()=>{});
})()));
const keep=(name,request,response)=>caches.open(name).then(c=>c.put(request,response)).catch(()=>{});
// Détection : le cache d'abord, ces fichiers ne changent jamais.
async function fromCache(event){
  const cached=await caches.match(event.request);if(cached)return cached;
  const response=await fetch(event.request);
  if(response.ok)event.waitUntil(keep(VISION,event.request,response.clone()));
  return response;
}
// App : le réseau d'abord, donc toujours la dernière version. Le cache sert hors connexion ou si le réseau traîne.
async function fromNetwork(event){
  const request=event.request, cached=caches.match(request).then(r=>r||(request.mode==="navigate"?caches.match("./index.html"):undefined));
  const network=fetch(request,{cache:"no-cache"}).then(response=>{if(response.ok)event.waitUntil(keep(CACHE,request,response.clone()));return response;});
  const slow=new Promise(resolve=>setTimeout(resolve,4000)).then(()=>cached);
  try{return (await Promise.race([network,slow]))||await network;}
  catch(error){const saved=await cached;if(saved)return saved;throw error;}
}
self.addEventListener("fetch",event=>{
  const url=new URL(event.request.url), vision=isVision(url);
  if(event.request.method!=="GET"||(url.origin!==location.origin&&!vision))return;
  event.respondWith(vision?fromCache(event):fromNetwork(event));
});
