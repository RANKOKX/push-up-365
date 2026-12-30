import {
  configured, auth, db, provider, signInWithPopup, signOut, onAuthStateChanged,
  doc, getDoc, setDoc, updateDoc, collection, addDoc, getDocs, query, where,
  serverTimestamp, runTransaction, limit
} from "./firebase.js";
import { PushupCounter, COUNTER_VERSION } from "./counter.js?v=9";

// Version affichée à côté du logo : elle prouve que le téléphone n'est pas resté sur l'ancien cache.
const APP_VERSION = 9;

const $ = id => document.getElementById(id);
const state = { user:null, profile:null, groups:[], days:{}, groupIds:[], groupsAt:0, stale:false, counter:null, deferredInstall:null, tab:"home", session:null, queue:{}, saveError:null, refused:[], sound:true, podiumId:null, podiumLoad:0 };
let today = new Date();
const dateKey = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
const start2027 = new Date(2027,0,1), end2027 = new Date(2028,0,1);
const dayOfYear = d => Math.floor((Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())-Date.UTC(d.getFullYear(),0,1))/86400000)+1;
const challengeDay = d => d >= start2027 && d < end2027 ? dayOfYear(d) : null;
const safeText = s => String(s ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const plural = (n,word) => `${n} ${word}${n>1?"s":""}`;
const isPodium = g => g.activity==="podium";
const podiums = () => state.groups.filter(isPodium);
const dbError = e => e?.code==="permission-denied" ? "accès refusé par Firebase. Il faut republier firestore.rules dans la console Firebase."
  : e?.code==="resource-exhausted" ? "limite gratuite de Firebase atteinte pour aujourd'hui."
  : e?.code==="unavailable" ? "pas de connexion." : e?.message||"inconnue";
let toastTimer;
function toast(message,ms=3000){$("toast").textContent=message;$("toast").classList.add("show");clearTimeout(toastTimer);toastTimer=setTimeout(()=>$("toast").classList.remove("show"),ms);}
// Une demande qui traîne est traitée comme une coupure : elle sera refaite.
const offlineError = () => Object.assign(new Error("Pas de connexion."),{code:"unavailable"});
function withTimeout(promise,ms=15000){let timer;return Promise.race([promise,new Promise((_,no)=>{timer=setTimeout(()=>no(offlineError()),ms);})]).finally(()=>clearTimeout(timer));}
// Sur un réseau faible, getDocs renvoie une liste vide sans erreur : on refuse cette réponse.
async function serverDocs(ref){const snap=await withTimeout(getDocs(ref));if(snap.metadata?.fromCache)throw offlineError();return snap;}
function show(id){$(id).classList.remove("hidden");}
function hide(id){$(id).classList.add("hidden");}
function setConnection(online){$("connection-state").innerHTML=`<i style="background:${online?"var(--green)":"#ff7777"}"></i> ${online?"En ligne":"Hors ligne"}`;}
window.addEventListener("online",()=>{setConnection(true);catchUp();});window.addEventListener("offline",()=>setConnection(false));setConnection(navigator.onLine);

if ("serviceWorker" in navigator) window.addEventListener("load",()=>navigator.serviceWorker.register("./sw.js",{updateViaCache:"none"}).then(r=>{swRegistration=r;return r.update();}).catch(()=>{}));
let swRegistration=null, reloadWanted=false;
// Une nouvelle version vient d'être installée : la page se recharge seule, jamais pendant une séance.
navigator.serviceWorker?.addEventListener("message",e=>{if(e.data?.version>APP_VERSION){reloadWanted=true;reloadIfFree();}});
function reloadIfFree(){if(reloadWanted&&!state.counter&&$("group-modal").classList.contains("hidden"))location.reload();}
window.addEventListener("beforeinstallprompt",e=>{e.preventDefault();state.deferredInstall=e;show("install-btn");});
$("install-btn").addEventListener("click",async()=>{if(!state.deferredInstall)return;state.deferredInstall.prompt();await state.deferredInstall.userChoice;state.deferredInstall=null;hide("install-btn");});

$("google-login").addEventListener("click", async()=>{
  if(!configured){$("firebase-warning").textContent="Firebase n'est pas encore configuré. Complète firebase.js avec les informations de ton projet Firebase, puis recharge la page.";show("firebase-warning");return;}
  try{await signInWithPopup(auth,provider);}catch(e){toast(authError(e));}
});
$("signout-btn").addEventListener("click",async()=>{if(!auth)return;if(unsent())await flushReps();await signOut(auth);});
$("profile-btn").addEventListener("click",()=>openTab("profile"));
document.querySelectorAll("[data-tab]").forEach(b=>b.addEventListener("click",()=>openTab(b.dataset.tab)));
document.querySelectorAll("[data-open-tab]").forEach(b=>b.addEventListener("click",()=>openTab(b.dataset.openTab)));
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>b.dataset.close==="camera-modal"?finishSession():hide(b.dataset.close)));
$("create-group-open").addEventListener("click",()=>openGroupModal("create"));
$("group-activity").addEventListener("change",updateActivityHelp);
$("join-group-open").addEventListener("click",()=>openGroupModal("join"));
$("create-group-form").addEventListener("submit",createGroup);
$("join-group-form").addEventListener("submit",joinGroup);
$("create-podium-open").addEventListener("click",()=>openGroupModal("create",true));
$("join-podium-open").addEventListener("click",()=>openGroupModal("join",true));
$("podium-refresh").addEventListener("click",()=>renderPodium());
$("podium-invite").addEventListener("click",invitePodium);
$("podium-camera").addEventListener("click",()=>startSession(false));
$("start-session").addEventListener("click",()=>startSession(false));
$("test-camera").addEventListener("click",()=>startSession(true));
$("finish-session").addEventListener("click",()=>finishSession());
$("undo-rep").addEventListener("click",undoRep);
$("share-diag").addEventListener("click",shareDiagnostic);
$("sync-retry").addEventListener("click",()=>catchUp(true));
// Le zoom du navigateur (pincement, double appui) déréglait l'écran caméra. style.css le bloque avec touch-action ;
// ceci sert aux iPhone qui n'en tiennent pas compte. Sur ordinateur, le zoom reste possible.
if(navigator.maxTouchPoints>0)for(const type of ["gesturestart","gesturechange"])document.addEventListener(type,e=>e.preventDefault(),{passive:false});
// Double appui : même sécurité. Les boutons et les champs gardent leurs appuis rapides.
let lastTap=0;
document.addEventListener("touchend",e=>{
  const quick=e.timeStamp-lastTap<350;lastTap=e.timeStamp;
  if(quick&&e.cancelable&&!e.target.closest?.("button,a,input,select,label"))e.preventDefault();
},{passive:false});
document.querySelectorAll("[data-version]").forEach(el=>{el.textContent=`v${APP_VERSION}`;});
$("camera-sound").addEventListener("click",()=>setSound(!state.sound));

function authError(e){const code=e?.code||"";return ({ "auth/unauthorized-domain":"Ajoute le domaine GitHub Pages dans Firebase Authentication > Paramètres > Domaines autorisés.","auth/popup-blocked":"Autorise les fenêtres pop-up pour te connecter avec Google.","auth/popup-closed-by-user":"Connexion annulée."})[code]||`Erreur Firebase : ${e?.message||"inconnue"}`;}
function openTab(tab){
  state.tab=tab;
  // Le calendrier s'ouvre depuis l'accueil : le bouton Accueil reste allumé.
  const active=tab==="calendar"?"home":tab;
  document.querySelectorAll(".nav-item").forEach(b=>{const on=b.dataset.tab===active;b.classList.toggle("active",on);if(on)b.setAttribute("aria-current","page");else b.removeAttribute("aria-current");});
  ["home","groups","podium","calendar","profile"].forEach(t=>$("tab-"+t).classList.toggle("hidden",t!==tab));
  window.scrollTo(0,0);renderTab();
}
// Les groupes et le podium sont relus dans Firestore uniquement quand leur onglet est ouvert.
function renderTab(){
  if(!state.user)return;
  if(state.tab==="groups")renderGroups();
  if(state.tab==="podium")renderPodium();
  // Groupe rejoint sur un autre appareil, ou total différent quelque part : on remet à jour.
  if(state.tab==="groups"||state.tab==="podium")reconcile();
}
// L'app peut rester ouverte plusieurs jours : la date est revérifiée régulièrement.
function refreshToday(){
  const now=new Date();
  if(state.counter||dateKey(now)===dateKey(today))return false;
  today=now;if(state.user)render();return true;
}
setInterval(refreshToday,30000);
document.addEventListener("visibilitychange",()=>{
  if(document.visibilityState!=="visible"){flushReps();return;}
  if(state.counter){resumeCamera();return;}
  swRegistration?.update().catch(()=>{});
  refreshToday();catchUp();
});
function localProfile(user){return {displayName:user.displayName||"Participant",photoURL:user.photoURL||"",email:user.email||""};}
async function loadProfile(user){
  const ref=doc(db,"users",user.uid), snap=await withTimeout(getDoc(ref));
  if(!snap.exists()) await setDoc(ref,{displayName:user.displayName||"Participant",photoURL:user.photoURL||"",email:user.email||"",createdAt:serverTimestamp()});
  state.profile=localProfile(user);
}
// Les jours de 2027 sont dans users/{uid}/days. Hors 2027, les règles refusent ces documents :
// le total du jour (échauffement) est alors gardé dans le profil.
const warmups = profile => Object.fromEntries(Object.entries(profile.echauffement||{}).map(([key,count])=>[key,{date:key,day:0,count,completed:false}]));
async function loadDays(){
  const uid=state.user.uid;
  const [snap,profile]=await Promise.all([serverDocs(collection(db,"users",uid,"days")),withTimeout(getDoc(doc(db,"users",uid)))]);
  const days=profile.exists()?warmups(profile.data()):{};
  snap.forEach(d=>days[d.id]=d.data());
  state.days=days;
}
// Relit seulement aujourd'hui (pompes faites sur un autre appareil), sans recharger toute l'année.
async function loadToday(){
  const uid=state.user.uid, key=dateKey(today), day=challengeDay(today);
  const snap=await withTimeout(getDoc(day?doc(db,"users",uid,"days",key):doc(db,"users",uid)));
  if(state.user?.uid!==uid||!snap.exists())return;
  const log=day?snap.data():warmups(snap.data())[key];
  if(log)state.days[key]=log;
}
// La liste n'est remplacée qu'une fois complète : une pompe envoyée pendant le chargement ne rate aucun groupe.
async function loadGroups(){
  const uid=state.user.uid, snap=await serverDocs(collection(db,"users",uid,"memberships"));
  const ids=snap.docs.map(d=>d.id), known=new Map(state.groups.map(g=>[g.id,g]));
  const found=await Promise.allSettled(ids.map(id=>withTimeout(getDoc(doc(db,"groups",id)))));
  if(state.user?.uid!==uid)return;
  const groups=[], targets=[];
  found.forEach((r,i)=>{
    const id=ids[i];
    if(r.status==="fulfilled"){if(r.value.exists()){groups.push({id,...r.value.data()});targets.push(id);}return;}
    if(r.reason?.code==="permission-denied")return; // plus membre de ce groupe
    targets.push(id);if(known.has(id))groups.push(known.get(id)); // illisible pour l'instant, mais les pompes y vont quand même
  });
  state.groups=groups;state.groupIds=targets;state.groupsAt=Date.now();
}
let groupsLoading=null;
function refreshGroups(maxAge=30000){
  if(Date.now()-state.groupsAt<maxAge)return Promise.resolve();
  groupsLoading||=loadGroups().finally(()=>{groupsLoading=null;});
  return groupsLoading;
}
async function onLogin(user){
  state.user=user;loadQueue();
  const loaded=await Promise.allSettled([loadProfile(user),loadDays(),loadGroups()]);
  // Réseau absent : l'app s'ouvre quand même et complète dès que possible.
  const refused=loaded.find(x=>x.status==="rejected"&&x.reason?.code!=="unavailable");
  if(refused)throw refused.reason;
  state.stale=loaded.some(x=>x.status==="rejected");
  hide("welcome-screen");show("app-screen");show("profile-btn");show("bottom-nav");document.body.classList.add("has-nav");
  $("profile-btn").textContent=(user.displayName||"?").slice(0,1).toUpperCase();
  $("user-firstname").textContent=(user.displayName||"Champion").split(" ")[0];
  $("profile-name").textContent=user.displayName||"Participant";$("profile-email").textContent=user.email||"";
  $("profile-avatar").textContent=(user.displayName||"?").slice(0,1).toUpperCase();
  try{state.podiumId=localStorage.getItem("pushup365-podium");}catch{}
  render();openTab("home");catchUp();
}
// Total du jour : ce qui est dans Firestore + ce qui attend d'être envoyé.
const waitingOn = key => {const q=state.queue[key];return q?q.wait+(q.lot?.n||0):0;};
const unsent = () => Object.keys(state.queue).reduce((sum,key)=>sum+waitingOn(key),0);
const countOn = key => Math.max(0,(state.days[key]?.count||0)+waitingOn(key));
function setRing(id,ratio){
  const c=$(id), pct=Math.max(0,Math.min(100,ratio*100));
  c.style.strokeDashoffset=100-pct;c.style.opacity=pct>0.5?1:0;
}
function streak(){
  let n=0;const d=new Date(today);
  if(!state.days[dateKey(d)]?.completed)d.setDate(d.getDate()-1);
  while(state.days[dateKey(d)]?.completed){n++;d.setDate(d.getDate()-1);}
  return n;
}
function render(){
  renderHome();renderCalendar();renderHomeGroups();renderTab();
}
function renderHome(){
  const d=challengeDay(today), key=dateKey(today), target=d||0, count=countOn(key), done=!!d&&count>=target;
  const daysLeft=Math.round((Date.UTC(2027,0,1)-Date.UTC(today.getFullYear(),today.getMonth(),today.getDate()))/86400000);
  $("day-number").textContent=d??"—";$("day-chip").classList.toggle("hidden",!d);
  $("day-date").textContent=today.toLocaleDateString("fr-FR",{day:"numeric",month:"long",year:"numeric"});
  $("today-label").textContent=d?(done?"Objectif du jour atteint":"Ton objectif du jour"):(daysLeft>0?"Le challenge commence le 1er janvier 2027":"Le challenge 2027 est terminé");
  // Hors 2027 il n'y a pas d'objectif, mais les pompes du jour comptent et s'affichent.
  const warm=!d&&count>0;
  $("hero-tag").textContent=d?"OBJECTIF DU JOUR":warm&&daysLeft>0?`ÉCHAUFFEMENT · J-${daysLeft}`:"COMPTE À REBOURS";
  $("daily-count").textContent=d||warm?count:(daysLeft>0?`J-${daysLeft}`:"Fini");
  $("daily-target").textContent=d?`sur ${plural(target,"pompe")}`:warm?`pompe${count>1?"s":""} aujourd’hui`:(daysLeft>0?"avant le jour 1":"Bravo");
  setRing("daily-ring",d?count/target:(daysLeft>0?Math.max(0,1-daysLeft/31):1));
  $("hero-card").classList.toggle("done",done);
  $("daily-status").textContent=d?(done?`Validé, ${count>target?`${count-target} en plus`:"rien à ajouter"} ✓`:count?`Encore ${plural(target-count,"pompe")}`:"La caméra compte, tout s’ajoute partout."):(daysLeft>0?"Tes pompes comptent déjà dans tes groupes et ton Podium. Le Défi démarre le 1er janvier.":"Tes pompes comptent toujours dans tes groupes et ton Podium.");
  $("start-session-label").textContent=done?"CONTINUER À LA CAMÉRA":"FAIRE MES POMPES";
  const logs=Object.values(state.days), total=logs.reduce((s,x)=>s+(x.count||0),0), doneDays=logs.filter(x=>x.completed).length;
  $("total-reps").textContent=total;$("days-done").textContent=doneDays;$("streak-days").textContent=streak();$("group-count").textContent=state.groups.length;
  const pct=Math.round(doneDays/365*100);$("year-percent").textContent=pct+"%";$("year-progress").style.width=pct+"%";$("year-done").textContent=`${doneDays} jour${doneDays===1?"":"s"} validé${doneDays===1?"":"s"}`;
  renderWeek();
}
function renderWeek(){
  const monday=new Date(today);monday.setDate(today.getDate()-(today.getDay()+6)%7);
  $("week-strip").innerHTML=["L","M","M","J","V","S","D"].map((letter,i)=>{
    const date=new Date(monday);date.setDate(monday.getDate()+i);
    const key=dateKey(date), d=challengeDay(date), count=countOn(key), done=!!d&&count>=d;
    const cls=["week-day",done?"done":"",key===dateKey(today)?"today":"",d||count?"":"off"].join(" ");
    return `<div class="${cls}" title="${date.toLocaleDateString("fr-FR")}"><small>${letter}</small><span style="--p:${d?Math.min(100,count/d*100):0}%"><b>${done?"✓":d??(count||"·")}</b></span></div>`;
  }).join("");
}
function renderCalendar(){
  const todayKey=dateKey(today), months=[];
  for(let m=0;m<12;m++){
    const size=new Date(2027,m+1,0).getDate();let cells="", doneCount=0;
    // Décalage pour que chaque colonne corresponde à un jour de la semaine, lundi en premier.
    cells+='<i></i>'.repeat((new Date(2027,m,1).getDay()+6)%7);
    for(let day=1;day<=size;day++){
      const date=new Date(2027,m,day), key=dateKey(date), n=dayOfYear(date), count=countOn(key), done=count>=n;
      if(done)doneCount++;
      const cls=["calendar-day",done?"done":count?"partial":"",key===todayKey?"today":"",date>today?"future":""].join(" ");
      cells+=`<div class="${cls}" style="--p:${Math.min(100,count/n*100)}%" title="${date.toLocaleDateString("fr-FR")} : objectif ${plural(n,"pompe")}">${n}</div>`;
    }
    const month=new Date(2027,m,1).toLocaleDateString("fr-FR",{month:"long"}), name=month[0].toUpperCase()+month.slice(1);
    months.push(`<section class="month"><h3>${name}<span>${doneCount} / ${size}</span></h3><div class="calendar-grid">${cells}</div></section>`);
  }
  $("calendar-grid").innerHTML=months.join("");
}
function openGroup(group){
  if(isPodium(group)){selectPodium(group.id);openTab("podium");}else openTab("groups");
}
function renderHomeGroups(){
  const home=$("home-groups");home.innerHTML="";
  home.className=state.groups.length?"stack":"empty-card";
  if(!state.groups.length){home.innerHTML='Tu n’as pas encore rejoint de groupe.<br><button class="text-btn">Créer ou rejoindre un groupe →</button>';home.querySelector("button").onclick=()=>openTab("groups");return;}
  state.groups.forEach(g=>{
    const el=document.createElement("button");el.type="button";el.className="home-group";
    el.innerHTML=`<span>${isPodium(g)?"🥇":"🏆"} ${safeText(g.name)}</span><span>${isPodium(g)?"Podium":"Challenge"} →</span>`;
    el.addEventListener("click",()=>openGroup(g));home.appendChild(el);
  });
}
function renderGroups(){
  const list=$("groups-list"), groups=state.groups.filter(g=>!isPodium(g));list.innerHTML="";
  if(!groups.length){list.innerHTML=`<div class="empty-card">Aucun groupe Challenge 2027 pour le moment.<br>${podiums().length?"Tes sessions Podium sont dans l’onglet Podium.":"Crée ton groupe ou rejoins celui de tes amis."}</div>`;return;}
  groups.forEach(g=>{
    const el=document.createElement("article");el.className="group-card";
    el.innerHTML=`<div class="group-card-head"><h3>🏆 ${safeText(g.name)}</h3><span class="group-code">CODE ${safeText(g.inviteCode||"—")}</span></div><p class="muted small">Challenge 2027 — jour 1 : 1 pompe, jour 2 : 2 pompes…</p><div class="member-list"><span class="muted small">Chargement des membres…</span></div>`;
    list.appendChild(el);loadGroupMembers(g,el.querySelector(".member-list"));
  });
}
// Membres d'un groupe avec leur compte du jour.
async function fetchMembers(group){
  const key=dateKey(today), snap=await serverDocs(collection(db,"groups",group.id,"members"));
  return Promise.all(snap.docs.map(async m=>{
    const day=await getDoc(doc(db,"groups",group.id,"members",m.id,"days",key)), data=day.exists()?day.data():{};
    return {id:m.id,name:m.data().displayName||"Participant",count:data.count||0,completed:data.completed===true};
  }));
}
// Ma propre ligne montre toujours le total du jour, le même que sur l'Accueil.
function withMyTotal(rows){
  const me=rows.find(r=>r.id===state.user.uid), key=dateKey(today), day=challengeDay(today);
  if(me&&(state.days[key]||waitingOn(key))){me.count=countOn(key);me.completed=!!day&&me.count>=day;}
  return rows;
}
async function loadGroupMembers(group,container){
  try{
    const rows=withMyTotal(await fetchMembers(group));container.innerHTML="";
    const target=challengeDay(today);
    rows.sort((a,b)=>b.count-a.count).forEach(r=>{
      const row=document.createElement("div");row.className="member-row";
      const status=!target?(r.count?plural(r.count,"pompe"):"Pas encore de pompes"):r.completed?`✓ ${plural(r.count,"pompe")}`:`${r.count} / ${target}`;
      row.innerHTML=`<div><span>${safeText(r.name)}${r.id===state.user.uid?" (toi)":""}</span><span class="member-status ${r.completed?"":"pending"}">${status}</span></div><div class="member-bar"><i style="width:${target?Math.min(100,r.count/target*100):0}%"></i></div>`;
      container.appendChild(row);
    });
    if(!rows.length)container.textContent="Aucun membre à afficher. Vérifie ta connexion.";
  }catch(e){container.textContent=`Impossible de charger les membres : ${dbError(e)}`;}
}

// ---------- Podium ----------
const currentPodium = () => podiums().find(g=>g.id===state.podiumId)||podiums()[0]||null;
function selectPodium(id){state.podiumId=id;try{localStorage.setItem("pushup365-podium",id);}catch{}}
async function renderPodium(){
  const group=currentPodium(), all=podiums(), load=++state.podiumLoad;
  $("podium-date").textContent=today.toLocaleDateString("fr-FR",{weekday:"long",day:"numeric",month:"long"});
  $("podium-empty").classList.toggle("hidden",!!group);$("podium-session").classList.toggle("hidden",!group);
  $("create-podium-open").className=`btn ${group?"btn-secondary":"btn-primary"}`;
  if(!group)return;
  const tabs=$("podium-switch");tabs.innerHTML="";tabs.classList.toggle("hidden",all.length<2);
  all.forEach(g=>{
    const b=document.createElement("button");b.type="button";b.textContent=g.name;
    b.classList.toggle("active",g.id===group.id);b.setAttribute("aria-pressed",String(g.id===group.id));
    b.addEventListener("click",()=>{selectPodium(g.id);renderPodium();});tabs.appendChild(b);
  });
  $("podium-name").textContent=group.name;$("podium-code").textContent=group.inviteCode||"—";
  // Changement de session : on n'affiche pas le classement de la précédente.
  if($("podium-stage").dataset.group!==group.id){$("podium-stage").dataset.group=group.id;drawPodium([]);$("podium-mine").textContent="—";$("podium-message").textContent="Chargement du classement…";}
  try{
    const rows=withMyTotal(await fetchMembers(group));
    if(load!==state.podiumLoad)return;
    if(!rows.length){$("podium-message").textContent="Classement indisponible. Vérifie ta connexion.";return;}
    rows.sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name,"fr"));
    // À égalité, deux personnes partagent la même place.
    rows.forEach(r=>{r.rank=r.count?1+rows.filter(x=>x.count>r.count).length:0;});
    drawPodium(rows);
    $("podium-mine").textContent=rows.find(r=>r.id===state.user.uid)?.count??0;
    $("podium-message").textContent=rows.length===1?"Tu es seul pour l’instant : invite tes potes avec le code.":rows[0].count?"":"Personne n’a encore fait de pompes aujourd’hui. À toi d’ouvrir le bal.";
  }catch(e){if(load===state.podiumLoad)$("podium-message").textContent=`Impossible de charger le classement : ${dbError(e)}`;}
}
function drawPodium(rows){
  const stage=$("podium-stage"), list=$("podium-list"), top=rows.filter(r=>r.count).slice(0,3), medal=["","🥇","🥈","🥉"];
  const name=r=>safeText(r.name)+(r.id===state.user.uid?" (toi)":"");
  stage.innerHTML=[1,0,2].map(i=>{
    const r=top[i];
    return r?`<div class="podium-place rank-${r.rank}"><div class="podium-avatar">${safeText(r.name.slice(0,1).toUpperCase())}</div><div class="podium-name">${safeText(r.name.split(" ")[0])}</div><div class="podium-count"><b>${r.count}</b> pompe${r.count>1?"s":""}</div><div class="podium-step">${medal[r.rank]}</div></div>`
      :`<div class="podium-place rank-0"><div class="podium-avatar">?</div><div class="podium-name">À prendre</div><div class="podium-count">&nbsp;</div><div class="podium-step"></div></div>`;
  }).join("");
  list.innerHTML=rows.map(r=>`<div class="podium-row${r.id===state.user.uid?" me":""}${r.count?"":" zero"}"><span>${r.rank?medal[r.rank]||`${r.rank}.`:"–"}</span><span>${name(r)}</span><span>${r.count?plural(r.count,"pompe"):"Pas encore de pompes"}</span></div>`).join("");
}
async function invitePodium(){
  const group=currentPodium();if(!group)return;
  const text=`Rejoins ma session Podium « ${group.name} » sur PUSH-UP 365. Onglet Podium, « Rejoindre avec un code » : ${group.inviteCode}`, url=location.origin+location.pathname;
  if(navigator.share){try{await navigator.share({title:"PUSH-UP 365",text,url});return;}catch(e){if(e.name==="AbortError")return;}}
  try{await navigator.clipboard.writeText(`${text}\n${url}`);toast("Invitation copiée, colle-la à tes potes.");}catch{toast(`Code à envoyer : ${group.inviteCode}`);}
}
function updateActivityHelp(){
  $("activity-help").textContent=$("group-activity").value==="podium"?"Session podium : invite tes amis avec le code, chacun fait ses pompes devant la caméra, le plus haut total du jour gagne.":"Objectif pré-enregistré : chaque jour de 2027, le nombre de pompes du jour.";
}
// podium=true : ouvert depuis l'onglet Podium, l'objectif est déjà choisi.
function openGroupModal(mode,podium=false){
  $("group-modal-title").textContent=mode==="create"?(podium?"Créer une session Podium":"Créer un groupe"):(podium?"Rejoindre une session":"Rejoindre un groupe");
  $("group-name-label").textContent=podium?"Nom de la session":"Nom du groupe";$("group-name").placeholder=podium?"Ex. Pompes entre potes":"Ex. Les motivés 2027";
  $("group-activity").value=podium?"podium":"challenge2027";$("group-activity").classList.toggle("hidden",podium);$("group-activity-label").classList.toggle("hidden",podium);updateActivityHelp();
  $("create-group-submit").textContent=podium?"Créer la session":"Créer le groupe";$("join-group-submit").textContent=podium?"Rejoindre la session":"Rejoindre le groupe";
  $("create-group-form").classList.toggle("hidden",mode!=="create");$("join-group-form").classList.toggle("hidden",mode!=="join");hide("group-modal-message");show("group-modal");
}
function randomCode(){const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";let s="";for(let i=0;i<8;i++)s+=chars[Math.floor(Math.random()*chars.length)];return s;}
async function createGroup(e){
  e.preventDefault();const name=$("group-name").value.trim();if(!name)return;
  const button=e.submitter;button.disabled=true;
  try{
    const code=randomCode(), activity=$("group-activity").value, groupRef=doc(collection(db,"groups")), uid=state.user.uid;
    await runTransaction(db,async tx=>{
      const inviteRef=doc(db,"inviteCodes",code), existing=await tx.get(inviteRef);
      if(existing.exists())throw new Error("CODE_COLLISION");
      tx.set(groupRef,{name,ownerUid:uid,inviteCode:code,activity,createdAt:serverTimestamp()});
      tx.set(inviteRef,{groupId:groupRef.id,createdAt:serverTimestamp()});
      tx.set(doc(db,"groups",groupRef.id,"members",uid),{uid,displayName:state.user.displayName||"Participant",inviteCode:code,joinedAt:serverTimestamp()});
      tx.set(doc(db,"users",uid,"memberships",groupRef.id),{groupId:groupRef.id,joinedAt:serverTimestamp()});
    });
    hide("group-modal");$("group-name").value="";await afterGroupChange(groupRef.id);toast(`${activity==="podium"?"Session créée":"Groupe créé"} ! Code : ${code}`);
  }catch(err){$("group-modal-message").textContent=err.message==="CODE_COLLISION"?"Réessaie, un code identique existe déjà.":`Erreur : ${dbError(err)}`;show("group-modal-message");}
  finally{button.disabled=false;}
}
// Recharge les groupes puis ouvre celui qui vient d'être créé ou rejoint.
async function afterGroupChange(groupId){
  await loadGroups();render();
  const group=state.groups.find(g=>g.id===groupId);if(!group)return;
  // Les pompes déjà faites aujourd'hui apparaissent tout de suite, dans un groupe comme dans un Podium.
  await flushReps();await reconcile(true);
  openGroup(group);
}
async function joinGroup(e){
  e.preventDefault();const code=$("invite-code").value.trim().toUpperCase();if(!code)return;
  const button=e.submitter;button.disabled=true;
  try{
    const groupId=await runTransaction(db,async tx=>{
      const inv=await tx.get(doc(db,"inviteCodes",code));
      if(!inv.exists())throw new Error("CODE_INVALID");
      // Le groupe n'est pas lu ici : les règles réservent sa lecture aux membres.
      const id=inv.data().groupId, uid=state.user.uid;
      if(state.groupIds.includes(id))return id;
      tx.set(doc(db,"groups",id,"members",uid),{uid,displayName:state.user.displayName||"Participant",inviteCode:code,joinedAt:serverTimestamp()});
      tx.set(doc(db,"users",uid,"memberships",id),{groupId:id,joinedAt:serverTimestamp()});
      return id;
    });
    const already=state.groupIds.includes(groupId);
    hide("group-modal");$("invite-code").value="";await afterGroupChange(groupId);toast(already?"Tu es déjà dans ce groupe.":"C’est bon, tu as rejoint le groupe !");
  }catch(err){$("group-modal-message").textContent=err.message==="CODE_INVALID"?"Code invalide. Vérifie le code auprès de ton ami.":`Impossible de rejoindre : ${dbError(err)}`;show("group-modal-message");}
  finally{button.disabled=false;}
}

// ---------- Enregistrement automatique ----------
// Une seule source : le total du jour de la personne. À chaque envoi, ce total est recopié tel quel
// dans tous ses groupes et tous ses Podiums. L'écran de départ ne change rien, et rien ne diverge.
//
// Chaque pompe entre d'abord dans une file gardée sur l'appareil : { "2027-01-04": { wait, lot } }.
// wait : pompes pas encore parties. lot : { id, n } en cours d'envoi. Le numéro du lot est noté dans
// Firestore : un lot renvoyé après une coupure n'est jamais compté deux fois.
let flushing=null, flushTimer=0, lastFlush=0;
const queueName = () => `pushup365-attente-${state.user?.uid}`;
const newId = () => Date.now().toString(36)+Math.random().toString(36).slice(2,10);
function loadQueue(){
  let saved={};try{saved=JSON.parse(localStorage.getItem(queueName()))||{};}catch{}
  // La version 7 gardait un simple nombre par jour.
  state.queue=Object.fromEntries(Object.entries(saved).map(([key,q])=>[key,typeof q==="number"?{wait:q,lot:null}:q]));
}
function saveQueue(){try{localStorage.setItem(queueName(),JSON.stringify(state.queue));}catch{}}
function queueReps(n){
  const q=state.queue[dateKey(today)]||={wait:0,lot:null};q.wait+=n;saveQueue();
  // Un envoi toutes les 5 secondes au plus, pour rester loin des limites gratuites de Firebase.
  clearTimeout(flushTimer);flushTimer=setTimeout(flushReps,Math.max(800,5000-(Date.now()-lastFlush)));
}
// Envoie toute la file. Renvoie true seulement quand Firestore a confirmé.
function flushReps(){
  clearTimeout(flushTimer);
  if(!state.user)return Promise.resolve(false);
  if(flushing)return flushing;
  if(!Object.keys(state.queue).length){state.saveError=null;updateSave();renderSync();return Promise.resolve(true);}
  // « flushing » est remis à zéro après coup, dans finally : le faire dans la fonction elle-même
  // laissait la version 7 bloquée, et plus aucune pompe ne partait.
  flushing=sendQueue().finally(()=>{flushing=null;lastFlush=Date.now();updateSave();renderSync();});
  return flushing;
}
async function sendQueue(){
  try{
    await refreshGroups();
    for(const key of Object.keys(state.queue)){
      const q=state.queue[key];
      while(q.lot||q.wait){
        if(!q.lot){q.lot={id:newId(),n:q.wait};q.wait=0;saveQueue();}
        await syncDay(key,q.lot);
        q.lot=null;saveQueue();
      }
      delete state.queue[key];saveQueue();
    }
    state.saveError=null;
    return true;
  }catch(e){
    console.error("Enregistrement impossible",e);
    state.saveError=e;flushTimer=setTimeout(flushReps,8000);
    return false;
  }
}
// Écrit le total du jour partout, en une seule fois : tout passe ou rien ne passe.
async function syncDay(key,lot=null){
  const uid=state.user.uid, day=challengeDay(new Date(`${key}T12:00:00`)), ids=[...state.groupIds];
  const profileRef=doc(db,"users",uid), mineRef=day?doc(db,"users",uid,"days",key):null;
  // Premier envoi du jour : on reprend ce qu'une ancienne version aurait écrit dans les groupes seulement.
  const floor=state.days[key]?state.days[key].count:Math.max(0,...await myCounts(key,ids));
  const write=targets=>withTimeout(runTransaction(db,async tx=>{
    const profile=await tx.get(profileRef), mine=mineRef?await tx.get(mineRef):null, data=profile.exists()?profile.data():{};
    const saved=mineRef?(mine.exists()?mine.data().count||0:null):data.echauffement?.[key]??null;
    const lots=data.lots||[], add=lot&&!lots.includes(lot.id)?lot.n:0;
    const count=Math.max(0,(saved??floor)+add), log={date:key,day:day||0,count,completed:!!day&&count>=day};
    const profileUpdate={};
    if(add)profileUpdate.lots=[...lots,lot.id].slice(-40);
    if(!mineRef)profileUpdate.echauffement={[key]:count};
    if(Object.keys(profileUpdate).length)tx.set(profileRef,profileUpdate,{merge:true});
    if(mineRef)tx.set(mineRef,{...log,updatedAt:serverTimestamp()});
    targets.forEach(id=>tx.set(doc(db,"groups",id,"members",uid,"days",key),{...log,updatedAt:serverTimestamp()}));
    return log;
  }));
  const refused=[];let log;
  try{log=await write(ids);}
  catch(e){
    if(e.code!=="permission-denied"||!ids.length)throw e;
    // Un groupe qui refuse ne doit pas bloquer les autres : total d'abord, puis chaque groupe à part.
    log=await write([]);
    for(const id of ids){try{log=await write([id]);}catch(error){if(error.code!=="permission-denied")throw error;refused.push(id);}}
    state.groupsAt=0;
  }
  state.refused=refused;state.days[key]=log;
  return log;
}
// Mes pompes du jour telles qu'elles sont écrites dans chaque groupe.
async function myCounts(key,ids=state.groupIds){
  const found=await Promise.allSettled(ids.map(id=>withTimeout(getDoc(doc(db,"groups",id,"members",state.user.uid,"days",key)))));
  return found.map(r=>{
    if(r.status==="fulfilled")return r.value.exists()?r.value.data().count||0:0;
    if(r.reason?.code==="permission-denied")return 0;
    throw r.reason;
  });
}
// Compare le total du jour avec chaque groupe, et corrige ceux qui diffèrent.
let reconciling=null, reconciledAt=0;
function reconcile(force=false){
  if(!state.user||state.counter||flushing||unsent()||(!force&&Date.now()-reconciledAt<20000))return Promise.resolve(reconciling);
  reconciling||=(async()=>{
    try{
      await refreshGroups(force?0:30000);
      const key=dateKey(today), counts=await myCounts(key), total=state.days[key]?.count;
      if(total===undefined?counts.some(c=>c>0):counts.some(c=>c!==total)){await syncDay(key);render();}
      reconciledAt=Date.now();
    }catch(e){if(e.code!=="unavailable")console.error("Vérification des groupes impossible",e);}
    finally{reconciling=null;renderSync();}
  })();
  return reconciling;
}
// À l'ouverture, au retour du réseau ou au retour dans l'app : tout ce qui manque est rattrapé.
async function catchUp(asked=false){
  if(!state.user)return;
  if(asked)toast("Nouvel essai…",8000);
  const sent=await flushReps();
  if(!state.user)return;
  try{if(!state.counter){await Promise.all([state.stale?loadDays():loadToday(),refreshGroups(state.stale?0:30000)]);state.stale=false;}}
  catch(e){if(e.code==="unavailable"){state.stale=true;clearTimeout(flushTimer);flushTimer=setTimeout(catchUp,8000);}}
  if(!state.user||state.counter){renderSync();return;}
  await reconcile();render();renderSync();
  if(asked)toast(sent&&!state.stale?"Tout est enregistré ✓":"Toujours pas de connexion. Tes pompes restent gardées ici.",4000);
}
// Bandeau visible sur tous les écrans tant que quelque chose n'est pas enregistré.
function renderSync(){
  const n=unsent(), error=state.saveError, names=state.refused.map(id=>state.groups.find(g=>g.id===id)?.name||"un groupe");
  let text="";
  if(error&&n!==0)text=`${n>0?plural(n,"pompe")+" pas encore enregistrée"+(n>1?"s":""):"Une correction n’est pas encore enregistrée"} : ${dbError(error)} ${n>0?"Elles sont gardées sur ce téléphone et repartiront toutes seules.":""}`;
  else if(names.length)text=`Total enregistré, sauf dans « ${names.join(" », « ")} » : Firebase refuse l’accès à ce groupe.`;
  else if(state.stale)text="Pas de connexion : tes totaux se mettront à jour dès que le réseau revient.";
  $("sync-text").textContent=text;$("sync-banner").classList.toggle("hidden",!text);
}
// Où les pompes viennent d'arriver, pour le message de confirmation.
function destinations(day){
  const g=state.groups.filter(x=>!isPodium(x)&&!state.refused.includes(x.id)).length, p=podiums().filter(x=>!state.refused.includes(x.id)).length;
  const list=[day?"Défi":"total du jour",g?plural(g,"groupe"):"",p?plural(p,"Podium"):""].filter(Boolean);
  return list.length>1?`${list.slice(0,-1).join(", ")} et ${list.at(-1)}`:list[0];
}

// ---------- Séance caméra ----------
let audio=null, wakeLock=null;
try{state.sound=localStorage.getItem("pushup365-son")!=="0";}catch{}
function setSound(on){
  state.sound=on;try{localStorage.setItem("pushup365-son",on?"1":"0");}catch{}
  $("camera-sound").setAttribute("aria-pressed",String(on));$("camera-sound").setAttribute("aria-label",on?"Couper le son":"Activer le son");
  if(on)beep();
}
function beep(notes=[[880,0],[1320,0.08]]){
  if(!state.sound||!audio)return;
  notes.forEach(([frequency,delay])=>{
    const osc=audio.createOscillator(), gain=audio.createGain(), at=audio.currentTime+delay;
    osc.frequency.value=frequency;gain.gain.setValueAtTime(0.25,at);gain.gain.exponentialRampToValueAtTime(0.001,at+0.16);
    osc.connect(gain).connect(audio.destination);osc.start(at);osc.stop(at+0.18);
  });
}
async function keepScreenOn(on){
  try{
    if(!on){await wakeLock?.release();wakeLock=null;return;}
    wakeLock=await navigator.wakeLock?.request("screen");
    if(!state.counter)keepScreenOn(false);
  }catch{}
}
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function confetti(){
  if(reducedMotion())return;
  const box=$("camera-modal");
  for(let i=0;i<36;i++){
    const bit=document.createElement("i");bit.className="confetti";bit.style.left=`${Math.random()*100}%`;bit.style.background=["#b7ff35","#a78bfa","#f4f7f3"][i%3];box.appendChild(bit);
    bit.animate([{transform:"translateY(-20px) rotate(0deg)",opacity:1},{transform:`translate(${Math.random()*120-60}px,${innerHeight+40}px) rotate(${Math.random()*900}deg)`,opacity:0.8}],{duration:1600+Math.random()*1400,easing:"cubic-bezier(.2,.6,.5,1)"}).onfinish=()=>bit.remove();
  }
}
// test=true : la caméra compte, mais rien n'est enregistré.
async function startSession(test=false){
  if(!navigator.mediaDevices?.getUserMedia){toast("La caméra nécessite HTTPS et un navigateur compatible.");return;}
  if(state.counter)return;
  refreshToday();
  const day=challengeDay(today);
  if(!test)refreshGroups(5000).catch(()=>{}); // groupe rejoint entre-temps sur un autre appareil
  // Le son doit être débloqué pendant l'appui sur le bouton, sinon iOS le refuse.
  try{audio||=new (window.AudioContext||window.webkitAudioContext)();audio.resume();}catch{}
  state.session={test,day,count:0,celebrated:!!day&&countOn(dateKey(today))>=day};
  $("camera-eyebrow").textContent=test?"TEST, RIEN N’EST ENREGISTRÉ":"SÉANCE EN COURS";
  $("finish-session").textContent=test?"Terminer le test":"Terminer";
  $("camera-diag").textContent="En attente de la caméra…";
  $("camera-placeholder").classList.remove("hidden");$("camera-frame").dataset.phase="wait";$("depth-fill").style.transform="scaleY(0)";
  $("camera-sound").setAttribute("aria-pressed",String(state.sound));
  show("camera-modal");document.body.classList.add("no-scroll");updateLive();updateSave();
  const video=$("camera-video"), frame=$("camera-frame");
  const counter=new PushupCounter({
    onCount:()=>{if(state.counter===counter)onRep();},
    onStatus:(text,type)=>{if(state.counter!==counter)return;$("camera-state").textContent=text;frame.dataset.status=type;$("camera-loading").textContent=text;if(type==="refused")beep([[300,0],[220,0.16]]);},
    onFrame:f=>{
      if(state.counter!==counter)return;
      $("camera-placeholder").classList.add("hidden");
      frame.dataset.phase=f.issue?"lost":f.phase;$("depth-fill").style.transform=`scaleY(${f.depth})`;
      if(!state.session.day||test)setRing("live-ring",f.depth);
      showDiagnostic(f);
    }
  });
  state.counter=counter;keepScreenOn(true);
  video.onresize=()=>{if(video.videoWidth)frame.style.setProperty("--ar",video.videoWidth/video.videoHeight);};
  try{await counter.start(video,$("camera-overlay"));}
  catch(e){
    counter.stop();
    if(state.counter!==counter)return; // fenêtre fermée pendant le chargement
    closeCamera();
    toast(e.name==="NotAllowedError"?"Caméra refusée. Autorise-la dans les réglages du navigateur, puis réessaie.":e.message||"Impossible de démarrer la caméra.");
  }
}
const PHASES={search:"position",up:"haut",down:"bas"};
let diagAt=0;
function showDiagnostic(f){
  const now=performance.now();if(now-diagAt<200&&!f.rep)return;diagAt=now;
  const n=x=>x===null?"—":x.toFixed(2).replace(".",",");
  $("camera-diag").textContent=[
    `Phase ${PHASES[f.phase]} · profondeur ${Math.max(0,f.percent)} %`,
    `h ${n(f.h)} · pic ${n(f.peak)} · debout ${Math.round(f.standing*100)} %`,
    f.phase==="search"?"Genoux : en attente de la position haute":f.knees===null?"Genoux : pas assez visibles, pompes comptées normalement"
      :`Genoux ${f.kneesDown?"au sol":"décollés"} · certitude au sol ${Math.round(f.knees*100)} % · refusées ${f.kneeCount}`,
    `${Math.round(f.fps)} i/s · ${Math.round(f.ms)} ms · ${f.model} · app v${APP_VERSION}, compteur v${COUNTER_VERSION}`,
    f.person?`Dernier refus : ${f.reject||"aucun"}`:"Corps non détecté"
  ].join("\n");
}
// Fichier de diagnostic : positions du corps seulement, aucune image. Rien ne part sans un partage volontaire.
async function shareDiagnostic(){
  if(!state.counter)return;
  const file=new File([state.counter.report()],"diagnostic-pompes.json",{type:"application/json"});
  if(navigator.canShare?.({files:[file]})){try{await navigator.share({files:[file],title:"Diagnostic PUSH-UP 365"});return;}catch(e){if(e.name==="AbortError")return;}}
  const a=document.createElement("a");a.href=URL.createObjectURL(file);a.download=file.name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);
}
function onRep(){
  const s=state.session;s.count++;if(!s.test)queueReps(1);
  beep();navigator.vibrate?.(40);
  const burst=$("rep-burst");burst.classList.remove("go");void burst.offsetWidth;burst.classList.add("go");
  updateLive();updateSave();
  if(!s.test&&s.day&&!s.celebrated&&countOn(dateKey(today))>=s.day){s.celebrated=true;confetti();beep([[660,0.1],[880,0.22],[1100,0.34],[1320,0.46]]);}
}
function undoRep(){
  const s=state.session;if(!s?.count)return;
  state.counter?.undo();s.count--;if(!s.test)queueReps(-1);
  updateLive();updateSave();
}
function updateLive(){
  const s=state.session;if(!s)return;
  const total=countOn(dateKey(today));
  $("live-count").textContent=s.count;$("undo-rep").disabled=!s.count;
  $("live-info").classList.toggle("hidden",s.test);
  $("live-goal").classList.toggle("hidden",!s.day);$("live-total").textContent=total;
  if(s.day&&!s.test){$("live-target").textContent=s.day;setRing("live-ring",total/s.day);}
}
function updateSave(){
  const s=state.session;if(!s)return;
  const el=$("camera-save"), n=unsent(), error=state.saveError;
  el.dataset.state=error&&n?"error":"";
  el.textContent=s.test?"Mode test : rien n’est ajouté à ton total."
    :error&&n?`Pas encore enregistré : ${dbError(error)} Tes pompes sont gardées sur ce téléphone.`
    :!s.count&&!n?`Chaque pompe s’ajoute partout : ${s.day?"Défi, ":""}groupes et Podium.`
    :n||state.queue[dateKey(today)]?"Enregistrement…":"Enregistré partout ✓";
}
// Retour dans l'app : iOS a pu couper la caméra.
function resumeCamera(){
  if(state.counter.running&&!state.counter.cameraAlive){finishSession();toast("La caméra a été coupée. Tes pompes sont gardées, relance une séance.");}
  else{$("camera-video").play().catch(()=>{});keepScreenOn(true);}
}
function closeCamera(){
  state.counter?.stop();state.counter=null;state.session=null;keepScreenOn(false);
  hide("camera-modal");document.body.classList.remove("no-scroll");refreshToday();reloadIfFree();
}
// Bouton Terminer ou croix : on attend la confirmation de Firestore avant d'annoncer que c'est enregistré.
async function finishSession(){
  const s=state.session;if(!s)return;
  const key=dateKey(today);
  closeCamera();renderHome();
  if(s.test){if(s.count)toast(`Test terminé : ${plural(s.count,"pompe")} détectée${s.count>1?"s":""}.`);return;}
  if(s.count)toast(`Enregistrement de ${plural(s.count,"pompe")}…`,20000);
  const ok=await flushReps();
  if(!state.user)return;
  render();
  if(!s.count)return;
  const total=countOn(key);
  if(!ok){toast(`${plural(s.count,"pompe")} gardée${s.count>1?"s":""} sur ce téléphone, pas encore enregistrée${s.count>1?"s":""}. Nouvel essai automatique.`,6000);return;}
  toast(`+${plural(s.count,"pompe")} : ${destinations(s.day)} ✓ ${s.day?(total>=s.day?"Objectif du jour atteint !":`Total du jour : ${total} / ${s.day}.`):`Total du jour : ${total}.`}`,5000);
}
if(configured){
  onAuthStateChanged(auth,async user=>{
    if(user){try{await onLogin(user);}catch(e){toast(`Erreur de chargement : ${dbError(e)}`);}}
    else{if(state.counter)closeCamera();state.user=null;state.groups=[];state.groupIds=[];state.groupsAt=0;state.days={};state.queue={};state.saveError=null;state.refused=[];state.stale=false;state.podiumId=null;clearTimeout(flushTimer);hide("app-screen");hide("profile-btn");hide("bottom-nav");document.body.classList.remove("has-nav");show("welcome-screen");}
  });
}else{
  $("firebase-warning").textContent="Avant de te connecter, configure Firebase dans firebase.js en suivant le guide README.md.";
  show("firebase-warning");
}
