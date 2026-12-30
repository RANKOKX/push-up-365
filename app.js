import {
  configured, auth, db, provider, signInWithPopup, signOut, onAuthStateChanged,
  doc, getDoc, setDoc, updateDoc, collection, addDoc, getDocs, query, where,
  serverTimestamp, runTransaction, limit
} from "./firebase.js";
import { PushupCounter, COUNTER_VERSION } from "./counter.js?v=7";

// Version affichée à côté du logo : elle prouve que le téléphone n'est pas resté sur l'ancien cache.
const APP_VERSION = 7;

const $ = id => document.getElementById(id);
const state = { user:null, profile:null, groups:[], days:{}, counter:null, deferredInstall:null, tab:"home", session:null, queue:{}, sound:true, podiumId:null, podiumLoad:0 };
let today = new Date();
const dateKey = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
const start2027 = new Date(2027,0,1), end2027 = new Date(2028,0,1);
const dayOfYear = d => Math.floor((Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())-Date.UTC(d.getFullYear(),0,1))/86400000)+1;
const challengeDay = d => d >= start2027 && d < end2027 ? dayOfYear(d) : null;
const safeText = s => String(s ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const plural = (n,word) => `${n} ${word}${n>1?"s":""}`;
const isPodium = g => g.activity==="podium";
const podiums = () => state.groups.filter(isPodium);
const dbError = e => e?.code==="permission-denied" ? "accès refusé par Firebase. Il faut republier firestore.rules dans la console Firebase." : e?.message||"inconnue";
let toastTimer;
function toast(message){$("toast").textContent=message;$("toast").classList.add("show");clearTimeout(toastTimer);toastTimer=setTimeout(()=>$("toast").classList.remove("show"),3000);}
function show(id){$(id).classList.remove("hidden");}
function hide(id){$(id).classList.add("hidden");}
function setConnection(online){$("connection-state").innerHTML=`<i style="background:${online?"var(--green)":"#ff7777"}"></i> ${online?"En ligne":"Hors ligne"}`;}
window.addEventListener("online",()=>{setConnection(true);flushReps();});window.addEventListener("offline",()=>setConnection(false));setConnection(navigator.onLine);

if ("serviceWorker" in navigator) window.addEventListener("load",()=>navigator.serviceWorker.register("./sw.js",{updateViaCache:"none"}).then(r=>r.update()).catch(()=>{}));
window.addEventListener("beforeinstallprompt",e=>{e.preventDefault();state.deferredInstall=e;show("install-btn");});
$("install-btn").addEventListener("click",async()=>{if(!state.deferredInstall)return;state.deferredInstall.prompt();await state.deferredInstall.userChoice;state.deferredInstall=null;hide("install-btn");});

$("google-login").addEventListener("click", async()=>{
  if(!configured){$("firebase-warning").textContent="Firebase n'est pas encore configuré. Complète firebase.js avec les informations de ton projet Firebase, puis recharge la page.";show("firebase-warning");return;}
  try{await signInWithPopup(auth,provider);}catch(e){toast(authError(e));}
});
$("signout-btn").addEventListener("click",async()=>{if(auth)await signOut(auth);});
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
document.querySelectorAll("[data-version]").forEach(el=>{el.textContent=APP_VERSION===COUNTER_VERSION?`v${APP_VERSION}`:`v${APP_VERSION} / compteur v${COUNTER_VERSION}`;});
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
  if(!refreshToday())renderTab();
});
function localProfile(user){return {displayName:user.displayName||"Participant",photoURL:user.photoURL||"",email:user.email||""};}
async function loadProfile(user){
  const ref=doc(db,"users",user.uid), snap=await getDoc(ref);
  if(!snap.exists()) await setDoc(ref,{displayName:user.displayName||"Participant",photoURL:user.photoURL||"",email:user.email||"",createdAt:serverTimestamp()});
  state.profile=localProfile(user);
}
async function loadDays(){
  state.days={};
  const snap=await getDocs(collection(db,"users",state.user.uid,"days"));
  snap.forEach(d=>state.days[d.id]=d.data());
}
async function loadGroups(){
  state.groups=[];
  const q=collection(db,"users",state.user.uid,"memberships");
  const snap=await getDocs(q);
  // Un groupe illisible ne doit pas bloquer l'ouverture de l'app.
  const found=await Promise.allSettled(snap.docs.map(m=>getDoc(doc(db,"groups",m.id))));
  found.forEach(r=>{if(r.status==="fulfilled"&&r.value.exists())state.groups.push({id:r.value.id,...r.value.data()});});
}
async function onLogin(user){
  state.user=user;await loadProfile(user);await Promise.all([loadDays(),loadGroups()]);
  hide("welcome-screen");show("app-screen");show("profile-btn");show("bottom-nav");document.body.classList.add("has-nav");
  $("profile-btn").textContent=(user.displayName||"?").slice(0,1).toUpperCase();
  $("user-firstname").textContent=(user.displayName||"Champion").split(" ")[0];
  $("profile-name").textContent=user.displayName||"Participant";$("profile-email").textContent=user.email||"";
  $("profile-avatar").textContent=(user.displayName||"?").slice(0,1).toUpperCase();
  try{state.podiumId=localStorage.getItem("pushup365-podium");}catch{}
  loadQueue();render();openTab("home");
  // Pompes comptées sans connexion la dernière fois : on les envoie maintenant.
  if(Object.keys(state.queue).length)flushReps().then(ok=>{if(ok)render();});
}
// Total du jour : ce qui est dans Firestore + ce qui attend d'être envoyé.
const countOn = key => Math.max(0,(state.days[key]?.count||0)+(state.queue[key]||0));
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
  $("hero-tag").textContent=d?"OBJECTIF DU JOUR":"COMPTE À REBOURS";
  $("daily-count").textContent=d?count:(daysLeft>0?`J-${daysLeft}`:"Fini");
  $("daily-target").textContent=d?`sur ${plural(target,"pompe")}`:(daysLeft>0?"avant le jour 1":"Bravo");
  setRing("daily-ring",d?count/target:(daysLeft>0?Math.max(0,1-daysLeft/31):1));
  $("hero-card").classList.toggle("done",done);
  const canRecord=!!d||podiums().length>0;
  $("daily-status").textContent=d?(done?`Validé, ${count>target?`${count-target} en plus`:"rien à ajouter"} ✓`:count?`Encore ${plural(target-count,"pompe")}`:"La caméra compte, tout s’ajoute tout seul."):(canRecord?"En attendant, tes pompes comptent pour le Podium.":"En attendant, crée une session Podium pour t’échauffer.");
  $("start-session").disabled=!canRecord;$("start-session-label").textContent=done?"CONTINUER À LA CAMÉRA":"FAIRE MES POMPES";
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
    const cls=["week-day",done?"done":"",key===dateKey(today)?"today":"",d?"":"off"].join(" ");
    return `<div class="${cls}" title="${date.toLocaleDateString("fr-FR")}"><small>${letter}</small><span style="--p:${d?Math.min(100,count/d*100):0}%"><b>${done?"✓":d??"·"}</b></span></div>`;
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
  const key=dateKey(today), snap=await getDocs(collection(db,"groups",group.id,"members"));
  return Promise.all(snap.docs.map(async m=>{
    const day=await getDoc(doc(db,"groups",group.id,"members",m.id,"days",key)), data=day.exists()?day.data():{};
    return {id:m.id,name:m.data().displayName||"Participant",count:data.count||0,completed:data.completed===true};
  }));
}
async function loadGroupMembers(group,container){
  try{
    const rows=await fetchMembers(group);container.innerHTML="";
    const target=challengeDay(today);
    rows.sort((a,b)=>b.count-a.count).forEach(r=>{
      const row=document.createElement("div");row.className="member-row";
      const status=!target?"Départ le 1er janvier":r.completed?`✓ ${plural(r.count,"pompe")}`:`${r.count} / ${target}`;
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
    const rows=await fetchMembers(group);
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
  // Les pompes déjà faites aujourd'hui apparaissent aussi dans un nouveau groupe Challenge.
  const key=dateKey(today), log=state.days[key];
  if(log&&!isPodium(group))await setDoc(doc(db,"groups",groupId,"members",state.user.uid,"days",key),{date:key,day:log.day,count:log.count,completed:log.completed,updatedAt:serverTimestamp()});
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
      if(state.groups.some(g=>g.id===id))return id;
      tx.set(doc(db,"groups",id,"members",uid),{uid,displayName:state.user.displayName||"Participant",inviteCode:code,joinedAt:serverTimestamp()});
      tx.set(doc(db,"users",uid,"memberships",id),{groupId:id,joinedAt:serverTimestamp()});
      return id;
    });
    const already=state.groups.some(g=>g.id===groupId);
    hide("group-modal");$("invite-code").value="";await afterGroupChange(groupId);toast(already?"Tu es déjà dans ce groupe.":"C’est bon, tu as rejoint le groupe !");
  }catch(err){$("group-modal-message").textContent=err.message==="CODE_INVALID"?"Code invalide. Vérifie le code auprès de ton ami.":`Impossible de rejoindre : ${dbError(err)}`;show("group-modal-message");}
  finally{button.disabled=false;}
}

// ---------- Enregistrement automatique ----------
// Chaque pompe comptée entre dans une file gardée sur l'appareil, puis part vers Firestore.
// Une coupure de réseau ou une app fermée ne fait donc rien perdre.
let flushing=null, flushTimer=0, lastFlush=0;
const queueName = () => `pushup365-attente-${state.user?.uid}`;
function loadQueue(){try{state.queue=JSON.parse(localStorage.getItem(queueName()))||{};}catch{state.queue={};}}
function saveQueue(){try{localStorage.setItem(queueName(),JSON.stringify(state.queue));}catch{}}
function queueReps(n){
  const key=dateKey(today);state.queue[key]=(state.queue[key]||0)+n;saveQueue();
  // Un envoi toutes les 5 secondes au plus, pour rester loin des limites gratuites de Firebase.
  clearTimeout(flushTimer);flushTimer=setTimeout(flushReps,Math.max(800,5000-(Date.now()-lastFlush)));
}
function flushReps(){
  clearTimeout(flushTimer);
  if(!state.user)return Promise.resolve(false);
  flushing||=(async()=>{
    try{
      for(const key of Object.keys(state.queue)){
        let n;
        while((n=state.queue[key])){
          const log=await addReps(n,key);
          state.queue[key]-=n;if(log)state.days[key]=log;saveQueue();
        }
        delete state.queue[key];saveQueue();
      }
      if(state.session)state.session.error=null;
      return true;
    }catch(e){
      if(state.session)state.session.error=e;
      flushTimer=setTimeout(flushReps,8000);
      return false;
    }finally{lastFlush=Date.now();flushing=null;updateSave();}
  })();
  return flushing;
}
// Ajoute n pompes au total du jour : Challenge 2027, groupes du challenge et sessions Podium.
async function addReps(n,key){
  const uid=state.user.uid, day=challengeDay(new Date(`${key}T12:00:00`));
  const dayRef=g=>doc(db,"groups",g.id,"members",uid,"days",key), podiumRefs=podiums().map(dayRef);
  return runTransaction(db,async tx=>{
    const countIn=snap=>snap?.exists()?(snap.data().count||0):0;
    const mineRef=day?doc(db,"users",uid,"days",key):null, mine=mineRef?await tx.get(mineRef):null;
    const olds=await Promise.all(podiumRefs.map(ref=>tx.get(ref)));
    podiumRefs.forEach((ref,i)=>tx.set(ref,{date:key,day:0,count:Math.max(0,countIn(olds[i])+n),completed:false,updatedAt:serverTimestamp()}));
    if(!day)return null;
    const count=Math.max(0,countIn(mine)+n), log={date:key,day,count,completed:count>=day};
    tx.set(mineRef,{...log,updatedAt:serverTimestamp()});
    state.groups.filter(g=>!isPodium(g)).forEach(g=>tx.set(dayRef(g),{...log,updatedAt:serverTimestamp()}));
    return log;
  });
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
  if(!test&&!day&&!podiums().length){toast("Crée d’abord une session Podium, ou utilise le test de la caméra.");return;}
  // Le son doit être débloqué pendant l'appui sur le bouton, sinon iOS le refuse.
  try{audio||=new (window.AudioContext||window.webkitAudioContext)();audio.resume();}catch{}
  state.session={test,day,count:0,celebrated:!!day&&countOn(dateKey(today))>=day,error:null};
  $("camera-eyebrow").textContent=test?"TEST, RIEN N’EST ENREGISTRÉ":"SÉANCE EN COURS";
  $("finish-session").textContent=test?"Terminer le test":"Terminer";
  $("camera-diag").textContent="En attente de la caméra…";
  $("camera-placeholder").classList.remove("hidden");$("camera-frame").dataset.phase="wait";$("depth-fill").style.transform="scaleY(0)";
  $("camera-sound").setAttribute("aria-pressed",String(state.sound));
  show("camera-modal");document.body.classList.add("no-scroll");updateLive();updateSave();
  const video=$("camera-video"), frame=$("camera-frame");
  const counter=new PushupCounter({
    onCount:()=>{if(state.counter===counter)onRep();},
    onStatus:(text,type)=>{if(state.counter!==counter)return;$("camera-state").textContent=text;frame.dataset.status=type;$("camera-loading").textContent=text;},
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
    `${Math.round(f.fps)} i/s · ${Math.round(f.ms)} ms · ${f.model} · v${COUNTER_VERSION}`,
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
  $("live-info").classList.toggle("hidden",s.test||!s.day);
  if(s.day&&!s.test){$("live-total").textContent=total;$("live-target").textContent=s.day;setRing("live-ring",total/s.day);}
}
function updateSave(){
  const s=state.session;if(!s)return;
  const waiting=Object.values(state.queue).reduce((a,b)=>a+Math.max(0,b),0), el=$("camera-save");
  el.dataset.state=s.error?"error":"";
  el.textContent=s.test?"Mode test : rien n’est ajouté à ton total."
    :s.error?`${s.error.code==="permission-denied"?"Envoi refusé par Firebase, règles à republier.":"Pas de connexion."} ${plural(waiting,"pompe")} gardée${waiting>1?"s":""} sur ce téléphone.`
    :!s.count?`Chaque pompe comptée s’ajoute toute seule ${s.day?"à ton total du jour":"au Podium"}.`
    :waiting?"Ajout en cours…":"Tout est ajouté ✓";
}
// Retour dans l'app : iOS a pu couper la caméra.
function resumeCamera(){
  if(state.counter.running&&!state.counter.cameraAlive){finishSession();toast("La caméra a été coupée. Tes pompes sont gardées, relance une séance.");}
  else{$("camera-video").play().catch(()=>{});keepScreenOn(true);}
}
function closeCamera(){
  state.counter?.stop();state.counter=null;state.session=null;keepScreenOn(false);
  hide("camera-modal");document.body.classList.remove("no-scroll");refreshToday();
}
// Bouton Terminer ou croix : les pompes sont déjà en file, il ne reste qu'à finir l'envoi.
async function finishSession(){
  const s=state.session;if(!s)return;
  const key=dateKey(today);
  closeCamera();renderHome();
  if(s.test){if(s.count)toast(`Test terminé : ${plural(s.count,"pompe")} détectée${s.count>1?"s":""}.`);return;}
  if(!s.count){flushReps();return;}
  const ok=await flushReps();render();
  const total=countOn(key), goal=s.day&&total>=s.day;
  toast(!ok?`Pas de connexion : ${plural(s.count,"pompe")} gardée${s.count>1?"s":""}, l’envoi reprendra tout seul.`
    :`+${plural(s.count,"pompe")}${!s.day?" sur le Podium !":goal?" ! Objectif du jour atteint.":` ! Total du jour : ${total} / ${s.day}.`}`);
}
if(configured){
  onAuthStateChanged(auth,async user=>{
    if(user){try{await onLogin(user);}catch(e){toast(`Erreur de chargement : ${dbError(e)}`);}}
    else{if(state.counter)closeCamera();state.user=null;state.groups=[];state.days={};state.queue={};state.podiumId=null;hide("app-screen");hide("profile-btn");hide("bottom-nav");document.body.classList.remove("has-nav");show("welcome-screen");}
  });
}else{
  $("firebase-warning").textContent="Avant de te connecter, configure Firebase dans firebase.js en suivant le guide README.md.";
  show("firebase-warning");
}
