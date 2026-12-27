import {
  configured, auth, db, provider, signInWithPopup, signOut, onAuthStateChanged,
  doc, getDoc, setDoc, updateDoc, collection, addDoc, getDocs, query, where,
  serverTimestamp, runTransaction, limit
} from "./firebase.js";
import { PushupCounter } from "./counter.js";

const $ = id => document.getElementById(id);
const state = { user:null, profile:null, groups:[], days:{}, counter:null, sessionCount:0, deferredInstall:null };
const today = new Date();
const dateKey = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
const start2027 = new Date(2027,0,1), end2027 = new Date(2028,0,1);
const dayOfYear = d => Math.floor((Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())-Date.UTC(d.getFullYear(),0,1))/86400000)+1;
const challengeDay = d => d >= start2027 && d < end2027 ? dayOfYear(d) : null;
const targetFor = d => challengeDay(d);
const safeText = s => String(s ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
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
document.querySelectorAll("[data-close]").forEach(b=>b.addEventListener("click",()=>hide(b.dataset.close)));
$("create-group-open").addEventListener("click",()=>openGroupModal("create"));
$("group-activity").addEventListener("change",e=>{$("activity-help").textContent=e.target.value==="podium"?"Session podium : invite tes amis avec le code, chacun enregistre librement ses pompes du jour, le plus haut total gagne.":"Objectif pré-enregistré : chaque jour de 2027, le nombre de pompes du jour.";});
$("join-group-open").addEventListener("click",()=>openGroupModal("join"));
$("create-group-form").addEventListener("submit",createGroup);
$("join-group-form").addEventListener("submit",joinGroup);
$("start-session").addEventListener("click",startSession);
$("stop-camera").addEventListener("click",()=>closeCamera(false));
$("finish-session").addEventListener("click",finishSession);

function authError(e){const code=e?.code||"";return ({ "auth/unauthorized-domain":"Ajoute le domaine GitHub Pages dans Firebase Authentication > Paramètres > Domaines autorisés.","auth/popup-blocked":"Autorise les fenêtres pop-up pour te connecter avec Google.","auth/popup-closed-by-user":"Connexion annulée."})[code]||`Erreur Firebase : ${e?.message||"inconnue"}`;}
function openTab(tab){document.querySelectorAll(".tab").forEach(b=>b.classList.toggle("active",b.dataset.tab===tab));["home","groups","calendar","profile"].forEach(t=>$("tab-"+t).classList.toggle("hidden",t!==tab));}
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
  for(const m of snap.docs){
    const g=await getDoc(doc(db,"groups",m.id));
    if(g.exists())state.groups.push({id:g.id,...g.data()});
  }
}
async function onLogin(user){
  state.user=user;await loadProfile(user);await Promise.all([loadDays(),loadGroups()]);
  hide("welcome-screen");show("app-screen");show("profile-btn");
  $("profile-btn").textContent=(user.displayName||"?").slice(0,1).toUpperCase();
  $("user-firstname").textContent=(user.displayName||"Champion").split(" ")[0];
  $("profile-name").textContent=user.displayName||"Participant";$("profile-email").textContent=user.email||"";
  $("profile-avatar").textContent=(user.displayName||"?").slice(0,1).toUpperCase();
  render();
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
  renderCalendar();renderGroups();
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
function renderGroups(){
  const list=$("groups-list"), home=$("home-groups");list.innerHTML="";
  if(!state.groups.length){list.innerHTML='<div class="empty-card">Aucun groupe pour le moment.<br>Crée ton groupe ou rejoins celui de tes amis.</div>';home.innerHTML='Tu n’as pas encore rejoint de groupe.<br><button class="text-btn" data-open-tab="groups">Créer ou rejoindre un groupe →</button>';home.querySelector("button").onclick=()=>openTab("groups");return;}
  home.innerHTML=`<div class="group-card"><b>${safeText(state.groups[0].name)}</b><p class="muted small">${state.groups.length} groupe(s) rejoint(s)</p><button class="text-btn" data-open-tab="groups">Ouvrir mes groupes →</button></div>`;home.querySelector("button").onclick=()=>openTab("groups");
  state.groups.forEach(g=>{
    const el=document.createElement("article");el.className="group-card";
    const podium=g.activity==="podium";
    el.innerHTML=`<div class="group-card-head"><h3>${podium?"🥇":"🏆"} ${safeText(g.name)}</h3><span class="group-code">CODE ${safeText(g.inviteCode||"—")}</span></div><p class="muted small">${podium?"Podium du jour — le plus de pompes gagne":"Challenge 2027 — jour 1 : 1 pompe, jour 2 : 2 pompes…"}</p><div class="member-list" id="members-${g.id}"><span class="muted small">Chargement des membres…</span></div>${podium?`<form class="podium-add"><input type="number" min="1" max="1000" placeholder="Pompes faites" required><button class="btn btn-primary" type="submit">＋ Ajouter</button></form>`:""}`;
    if(podium)el.querySelector(".podium-add").addEventListener("submit",e=>addPodiumReps(e,g));
    list.appendChild(el);loadGroupMembers(g,el.querySelector(".member-list"));
  });
}
async function loadGroupMembers(group,container){
  try{
    const snap=await getDocs(collection(db,"groups",group.id,"members"));const members=snap.docs;
    const todayLog=dateKey(today);container.innerHTML="";
    const rows=[];
    for(const m of members){
      const data=m.data();let completed=false,count=0;
      try{const day=await getDoc(doc(db,"groups",group.id,"members",m.id,"days",todayLog));if(day.exists()){completed=day.data().completed===true;count=day.data().count||0;}}catch{}
      rows.push({id:m.id,name:data.displayName||"Participant",completed,count});
    }
    if(group.activity==="podium")rows.sort((a,b)=>b.count-a.count);
    rows.forEach((r,i)=>{
      const row=document.createElement("div");row.className="member-row";
      const medal=group.activity==="podium"?["🥇","🥈","🥉"][i]||`${i+1}.`:"";
      const status=group.activity==="podium"?`${r.count} pompe${r.count>1?"s":""} aujourd'hui`:(r.completed?"✓ Séance validée":"En attente");
      row.innerHTML=`<span>${medal} ${safeText(r.name)}${r.id===state.user.uid?" (toi)":""}</span><span class="member-status ${r.completed||r.count?"":"pending"}">${status}</span>`;
      container.appendChild(row);
    });
    if(!members.length)container.textContent="Aucun membre.";
  }catch(e){container.textContent="Impossible de charger les membres. Vérifie les règles Firestore.";}
}
async function addPodiumReps(e,group){
  e.preventDefault();const input=e.target.querySelector("input"),n=parseInt(input.value,10);
  if(!n||n<1)return;const button=e.target.querySelector("button");button.disabled=true;
  try{
    const key=dateKey(today),uid=state.user.uid,ref=doc(db,"groups",group.id,"members",uid,"days",key);
    await runTransaction(db,async tx=>{
      const old=await tx.get(ref),total=(old.exists()?(old.data().count||0):0)+n;
      tx.set(ref,{date:key,day:0,count:total,completed:false,updatedAt:serverTimestamp()});
    });
    input.value="";renderGroups();toast(`+${n} pompes ajoutées au podium !`);
  }catch(err){toast(`Erreur : ${err.message}`);}
  finally{button.disabled=false;}
}
function openGroupModal(mode){
  $("group-modal-title").textContent=mode==="create"?"Créer un groupe":"Rejoindre un groupe";
  $("create-group-form").classList.toggle("hidden",mode!=="create");$("join-group-form").classList.toggle("hidden",mode!=="join");hide("group-modal-message");show("group-modal");
}
function randomCode(){const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";let s="";for(let i=0;i<8;i++)s+=chars[Math.floor(Math.random()*chars.length)];return s;}
async function createGroup(e){
  e.preventDefault();const name=$("group-name").value.trim();if(!name)return;
  const button=e.submitter;button.disabled=true;
  try{
    const code=randomCode(), groupRef=doc(collection(db,"groups")), uid=state.user.uid;
    await runTransaction(db,async tx=>{
      const inviteRef=doc(db,"inviteCodes",code), existing=await tx.get(inviteRef);
      if(existing.exists())throw new Error("CODE_COLLISION");
      tx.set(groupRef,{name,ownerUid:uid,inviteCode:code,activity:$("group-activity").value,createdAt:serverTimestamp()});
      tx.set(inviteRef,{groupId:groupRef.id,createdAt:serverTimestamp()});
      tx.set(doc(db,"groups",groupRef.id,"members",uid),{uid,displayName:state.user.displayName||"Participant",inviteCode:code,joinedAt:serverTimestamp()});
      tx.set(doc(db,"users",uid,"memberships",groupRef.id),{groupId:groupRef.id,joinedAt:serverTimestamp()});
    });
    hide("group-modal");$("group-name").value="";await loadGroups();render();toast(`Groupe créé ! Code : ${code}`);
  }catch(err){$("group-modal-message").textContent=err.message==="CODE_COLLISION"?"Réessaie, un code identique existe déjà.":`Erreur : ${err.message}`;show("group-modal-message");}
  finally{button.disabled=false;}
}
async function joinGroup(e){
  e.preventDefault();const code=$("invite-code").value.trim().toUpperCase();if(!code)return;
  const button=e.submitter;button.disabled=true;
  try{
    await runTransaction(db,async tx=>{
      const inviteRef=doc(db,"inviteCodes",code), inv=await tx.get(inviteRef);
      if(!inv.exists())throw new Error("CODE_INVALID");
      const groupId=inv.data().groupId, groupRef=doc(db,"groups",groupId), group=await tx.get(groupRef);
      if(!group.exists())throw new Error("GROUP_MISSING");
      const uid=state.user.uid, memberRef=doc(db,"groups",groupId,"members",uid), membershipRef=doc(db,"users",uid,"memberships",groupId);
      tx.set(memberRef,{uid,displayName:state.user.displayName||"Participant",inviteCode:code,joinedAt:serverTimestamp()});
      tx.set(membershipRef,{groupId,joinedAt:serverTimestamp()});
    });
    hide("group-modal");$("invite-code").value="";await loadGroups();render();toast("Tu as rejoint le groupe !");
  }catch(err){$("group-modal-message").textContent=err.message==="CODE_INVALID"?"Code invalide. Vérifie le code auprès de ton ami.":`Impossible de rejoindre : ${err.message}`;show("group-modal-message");}
  finally{button.disabled=false;}
}
async function startSession(){
  if(!navigator.mediaDevices?.getUserMedia){toast("La caméra nécessite HTTPS et un navigateur compatible.");return;}
  $("live-count").textContent="0";$("live-target").textContent=targetFor(today);$("finish-session").disabled=true;
  $("camera-placeholder").classList.remove("hidden");$("camera-placeholder").querySelector("b").textContent="Préparation de la caméra";
  $("camera-hint").textContent="Place-toi de profil, avec les épaules, les coudes et les poignets visibles.";
  show("camera-modal");
  state.counter=new PushupCounter({onCount:n=>{$("live-count").textContent=n;$("finish-session").disabled=n===0;},onStatus:s=>{$("camera-state").textContent=s;$("camera-hint").textContent=s;}});
  try{
    await state.counter.start($("camera-video"),$("camera-overlay"));
    $("camera-placeholder").classList.add("hidden");
    $("camera-state").textContent="Caméra active — comptage en cours";
  }catch(e){state.counter?.stop();state.counter=null;hide("camera-modal");toast(e.name==="NotAllowedError"?"Autorise l'accès à la caméra dans ton navigateur.":e.message||"Impossible de démarrer la caméra.");}
}
function closeCamera(showMessage=true){
  state.counter?.stop();state.counter=null;hide("camera-modal");
  if(showMessage)toast("Séance arrêtée. Rien n'a été enregistré.");
}
async function finishSession(){
  const count=state.counter?.count||0, target=targetFor(today);
  if(!count||!state.user)return;
  $("finish-session").disabled=true;
  try{
    const key=dateKey(today), uid=state.user.uid;
    await runTransaction(db,async tx=>{
      const userDay=doc(db,"users",uid,"days",key), old=await tx.get(userDay);
      if(old.exists()&&old.data().completed)throw new Error("ALREADY_DONE");
      const totalForDay=(old.exists()?(old.data().count||0):0)+count;
      const payload={date:key,day:target,count:totalForDay,completed:totalForDay>=target,updatedAt:serverTimestamp()};
      tx.set(userDay,payload);
      // Copie du statut et du compte dans chaque groupe de l'utilisateur.
      for(const group of state.groups){
        if(group.activity==="podium")continue;
        tx.set(doc(db,"groups",group.id,"members",uid,"days",key),payload);
      }
    });
    state.counter.stop();state.counter=null;hide("camera-modal");await loadDays();render();
    toast(count>=target?"Séance enregistrée, objectif atteint !":`Séance enregistrée : ${count}/${target}. Tu peux compléter plus tard.`);
  }catch(e){$("finish-session").disabled=false;toast(e.message==="ALREADY_DONE"?"Une séance est déjà enregistrée aujourd'hui.":`Erreur d'enregistrement : ${e.message}`);}
}
if(configured){
  onAuthStateChanged(auth,async user=>{
    if(user){try{await onLogin(user);}catch(e){toast(`Erreur de chargement : ${e.message}`);}}
    else{state.user=null;hide("app-screen");hide("profile-btn");show("welcome-screen");}
  });
}else{
  $("firebase-warning").textContent="Avant de te connecter, configure Firebase dans firebase.js en suivant le guide README.md.";
  show("firebase-warning");
}
