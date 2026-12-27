import {
  configured, auth, db, provider, signInWithPopup, signOut, onAuthStateChanged,
  doc, getDoc, setDoc, updateDoc, collection, addDoc, getDocs, query, where,
  serverTimestamp, runTransaction, limit
} from "./firebase.js";
import { PushupCounter } from "./counter.js";

const $ = id => document.getElementById(id);
const state = { user:null, profile:null, groups:[], days:{}, counter:null, sessionCount:0, deferredInstall:null, tab:"home", cameraTest:false, podiumId:null, podiumFix:false, podiumLoad:0 };
let today = new Date();
const dateKey = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
const start2027 = new Date(2027,0,1), end2027 = new Date(2028,0,1);
const dayOfYear = d => Math.floor((Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())-Date.UTC(d.getFullYear(),0,1))/86400000)+1;
const challengeDay = d => d >= start2027 && d < end2027 ? dayOfYear(d) : null;
const targetFor = d => challengeDay(d);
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
window.addEventListener("online",()=>setConnection(true));window.addEventListener("offline",()=>setConnection(false));setConnection(navigator.onLine);

if ("serviceWorker" in navigator) window.addEventListener("load",()=>navigator.serviceWorker.register("./sw.js").catch(()=>{}));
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
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>b.dataset.close==="camera-modal"?closeCamera(false):hide(b.dataset.close)));
$("create-group-open").addEventListener("click",()=>openGroupModal("create"));
$("group-activity").addEventListener("change",updateActivityHelp);
$("join-group-open").addEventListener("click",()=>openGroupModal("join"));
$("create-group-form").addEventListener("submit",createGroup);
$("join-group-form").addEventListener("submit",joinGroup);
$("create-podium-open").addEventListener("click",()=>openGroupModal("create",true));
$("join-podium-open").addEventListener("click",()=>openGroupModal("join",true));
$("podium-refresh").addEventListener("click",()=>renderPodium());
$("podium-invite").addEventListener("click",invitePodium);
$("podium-form").addEventListener("submit",savePodiumReps);
$("podium-fix").addEventListener("click",()=>setPodiumFix(!state.podiumFix));
$("podium-quick").addEventListener("click",e=>{const add=Number(e.target.dataset.add);if(add)$("podium-reps").value=Math.min(1000,(parseInt($("podium-reps").value,10)||0)+add);});
$("start-session").addEventListener("click",()=>startSession(false));
$("test-camera").addEventListener("click",()=>startSession(true));
$("stop-camera").addEventListener("click",()=>closeCamera(false));
$("finish-session").addEventListener("click",finishSession);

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
document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible"&&!refreshToday())renderTab();});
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
  render();openTab("home");
}
function render(){
  const d=challengeDay(today), key=dateKey(today), log=state.days[key], target=d||0, count=log?.count||0;
  $("day-number").textContent=d??"—";$("daily-target").textContent=target||"—";
  $("day-date").textContent=today.toLocaleDateString("fr-FR",{day:"numeric",month:"long",year:"numeric"});
  $("today-label").textContent=d?"Ton objectif du jour":"Le challenge commence le 1er janvier 2027";
  $("daily-progress-text").textContent=`${count} / ${target} effectuée${count>1?"s":""}`;
  $("daily-percent").textContent=target?`${Math.min(100,Math.round(count/target*100))} %`:"—";
  $("daily-progress").style.width=target?`${Math.min(100,count/target*100)}%`:"0%";
  $("daily-status").textContent=log?.completed?"Séance du jour enregistrée ✓":(d?"Séance non enregistrée":"Le challenge n'est pas encore commencé.");
  $("start-session").disabled=!d || !!log?.completed;
  $("start-session").textContent=log?.completed?"✓ SÉANCE ENREGISTRÉE":"◎ ENREGISTRER MA SÉANCE";
  const logs=Object.values(state.days), total=logs.reduce((s,x)=>s+(x.count||0),0), done=logs.filter(x=>x.completed).length;
  $("total-reps").textContent=total;$("days-done").textContent=done;$("group-count").textContent=state.groups.length;
  const pct=Math.round(done/365*100);$("year-percent").textContent=pct+"%";$("year-progress").style.width=pct+"%";$("year-done").textContent=`${done} jour${done===1?"":"s"} validé${done===1?"":"s"}`;
  renderCalendar();renderHomeGroups();renderTab();
}
function renderCalendar(){
  const grid=$("calendar-grid");grid.innerHTML="";
  const todayKey=dateKey(today);
  for(let i=1;i<=365;i++){
    const date=new Date(2027,0,i), key=dateKey(date), el=document.createElement("div");
    el.className="calendar-day"+(state.days[key]?.completed?" done":"")+(key===todayKey?" today":"")+(date>today?" future":"");
    el.textContent=i;el.title=`${date.toLocaleDateString("fr-FR")} — objectif ${i} pompe${i>1?"s":""}`;
    grid.appendChild(el);
  }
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
    rows.forEach(r=>{
      const row=document.createElement("div");row.className="member-row";
      row.innerHTML=`<span>${safeText(r.name)}${r.id===state.user.uid?" (toi)":""}</span><span class="member-status ${r.completed?"":"pending"}">${r.completed?"✓ Séance validée":"En attente"}</span>`;
      container.appendChild(row);
    });
    if(!rows.length)container.textContent="Aucun membre à afficher. Vérifie ta connexion.";
  }catch(e){container.textContent=`Impossible de charger les membres : ${dbError(e)}`;}
}

// ---------- Podium ----------
const currentPodium = () => podiums().find(g=>g.id===state.podiumId)||podiums()[0]||null;
function selectPodium(id){state.podiumId=id;try{localStorage.setItem("pushup365-podium",id);}catch{}}
function setPodiumFix(on){
  state.podiumFix=on;const input=$("podium-reps");
  $("podium-reps-label").textContent=on?"Ton total exact du jour":"Pompes que tu viens de faire";
  $("podium-submit").textContent=on?"Corriger":"Ajouter";
  $("podium-fix").textContent=on?"Annuler la correction":"Corriger mon total du jour";
  $("podium-quick").classList.toggle("hidden",on);
  input.min=on?"0":"1";input.max=on?"9999":"1000";input.value="";
}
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
    b.addEventListener("click",()=>{selectPodium(g.id);setPodiumFix(false);renderPodium();});tabs.appendChild(b);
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
async function savePodiumReps(e){
  e.preventDefault();refreshToday();
  const group=currentPodium(), input=$("podium-reps"), button=$("podium-submit"), fix=state.podiumFix, n=parseInt(input.value,10);
  if(!group||!Number.isInteger(n)||n<(fix?0:1))return;
  button.disabled=true;
  try{
    const key=dateKey(today), ref=doc(db,"groups",group.id,"members",state.user.uid,"days",key);
    const total=await runTransaction(db,async tx=>{
      const old=await tx.get(ref), count=fix?n:(old.exists()?(old.data().count||0):0)+n;
      tx.set(ref,{date:key,day:0,count,completed:false,updatedAt:serverTimestamp()});
      return count;
    });
    if(fix)setPodiumFix(false);input.value="";input.blur();renderPodium();
    toast(fix?`Total du jour corrigé : ${plural(total,"pompe")}.`:`+${plural(n,"pompe")} ! Total du jour : ${total}.`);
  }catch(err){toast(`Pompes non enregistrées : ${dbError(err)}`);}
  finally{button.disabled=false;}
}
async function invitePodium(){
  const group=currentPodium();if(!group)return;
  const text=`Rejoins ma session Podium « ${group.name} » sur PUSH-UP 365. Onglet Podium, « Rejoindre avec un code » : ${group.inviteCode}`, url=location.origin+location.pathname;
  if(navigator.share){try{await navigator.share({title:"PUSH-UP 365",text,url});return;}catch(e){if(e.name==="AbortError")return;}}
  try{await navigator.clipboard.writeText(`${text}\n${url}`);toast("Invitation copiée, colle-la à tes potes.");}catch{toast(`Code à envoyer : ${group.inviteCode}`);}
}
function updateActivityHelp(){
  $("activity-help").textContent=$("group-activity").value==="podium"?"Session podium : invite tes amis avec le code, chacun enregistre librement ses pompes du jour, le plus haut total gagne.":"Objectif pré-enregistré : chaque jour de 2027, le nombre de pompes du jour.";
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
  const group=state.groups.find(g=>g.id===groupId);if(group)openGroup(group);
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
// test=true : la caméra compte, mais rien n'est enregistré.
async function startSession(test=false){
  if(!navigator.mediaDevices?.getUserMedia){toast("La caméra nécessite HTTPS et un navigateur compatible.");return;}
  refreshToday();state.cameraTest=test;
  const target=targetFor(today)||0, already=state.days[dateKey(today)]?.count||0;
  $("camera-eyebrow").textContent=test?"TEST, RIEN N’EST ENREGISTRÉ":"SÉANCE EN COURS";
  $("live-target-label").textContent=test?"MODE":(already?"RESTE À FAIRE":"OBJECTIF");$("live-target").textContent=test?"Test":Math.max(0,target-already);
  $("live-count").textContent="0";$("finish-session").disabled=true;$("finish-session").classList.toggle("hidden",test);
  $("camera-placeholder").classList.remove("hidden");$("camera-placeholder").querySelector("b").textContent="Préparation de la caméra";
  $("camera-hint").textContent="Place-toi de profil, avec les épaules, les coudes et les poignets visibles.";
  show("camera-modal");
  const counter=new PushupCounter({onCount:n=>{$("live-count").textContent=n;$("finish-session").disabled=n===0;},onStatus:s=>{if(state.counter!==counter)return;$("camera-state").textContent=s;$("camera-hint").textContent=s;}});
  state.counter=counter;
  try{
    await counter.start($("camera-video"),$("camera-overlay"));
    $("camera-placeholder").classList.add("hidden");
    $("camera-state").textContent="Caméra active — comptage en cours";
  }catch(e){
    counter.stop();
    if(state.counter!==counter)return; // fenêtre fermée pendant le chargement
    state.counter=null;hide("camera-modal");toast(e.name==="NotAllowedError"?"Autorise l'accès à la caméra dans ton navigateur.":e.message||"Impossible de démarrer la caméra.");
  }
}
function closeCamera(showMessage=true){
  state.counter?.stop();state.counter=null;hide("camera-modal");refreshToday();
  if(showMessage)toast("Séance arrêtée. Rien n'a été enregistré.");
}
async function finishSession(){
  const count=state.counter?.count||0, target=targetFor(today);
  if(!count||!state.user||state.cameraTest)return;
  $("finish-session").disabled=true;
  try{
    const key=dateKey(today), uid=state.user.uid;
    const total=await runTransaction(db,async tx=>{
      const userDay=doc(db,"users",uid,"days",key), old=await tx.get(userDay);
      if(old.exists()&&old.data().completed)throw new Error("ALREADY_DONE");
      const totalForDay=(old.exists()?(old.data().count||0):0)+count;
      const payload={date:key,day:target,count:totalForDay,completed:totalForDay>=target,updatedAt:serverTimestamp()};
      tx.set(userDay,payload);
      // Copie du statut et du compte dans chaque groupe de l'utilisateur.
      for(const group of state.groups){
        if(isPodium(group))continue;
        tx.set(doc(db,"groups",group.id,"members",uid,"days",key),payload);
      }
      return totalForDay;
    });
    state.counter.stop();state.counter=null;hide("camera-modal");await loadDays();render();refreshToday();
    toast(total>=target?"Séance enregistrée, objectif atteint !":`Séance enregistrée : ${total}/${target}. Tu peux compléter plus tard.`);
  }catch(e){$("finish-session").disabled=false;toast(e.message==="ALREADY_DONE"?"Une séance est déjà enregistrée aujourd'hui.":`Erreur d'enregistrement : ${dbError(e)}`);}
}
if(configured){
  onAuthStateChanged(auth,async user=>{
    if(user){try{await onLogin(user);}catch(e){toast(`Erreur de chargement : ${dbError(e)}`);}}
    else{state.user=null;state.groups=[];state.days={};state.podiumId=null;hide("app-screen");hide("profile-btn");hide("bottom-nav");document.body.classList.remove("has-nav");show("welcome-screen");}
  });
}else{
  $("firebase-warning").textContent="Avant de te connecter, configure Firebase dans firebase.js en suivant le guide README.md.";
  show("firebase-warning");
}
