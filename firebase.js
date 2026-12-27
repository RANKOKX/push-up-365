import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, updateDoc, collection, addDoc, getDocs, query, where, serverTimestamp, runTransaction, limit } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
const firebaseConfig = {
  apiKey: "AIzaSyCnzwKZNyhX50MuUKFASgGyYt79vSXnu50",
  authDomain: "push-up-365.firebaseapp.com",
  projectId: "push-up-365",
  storageBucket: "push-up-365.firebasestorage.app",
  messagingSenderId: "335529091474",
  appId: "1:335529091474:web:afe2c1a2c5fa56efffa14b"
};
const configured = !Object.values(firebaseConfig).some(v => String(v).startsWith("REMPLACER_"));
let app, auth, db, provider;
if (configured) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db = getFirestore(app);
  provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
}
export { configured, auth, db, provider, signInWithPopup, signOut, onAuthStateChanged,
  doc, getDoc, setDoc, updateDoc, collection, addDoc, getDocs, query, where,
  serverTimestamp, runTransaction, limit };
