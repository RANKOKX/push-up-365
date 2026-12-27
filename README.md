# PUSH-UP 365 — V1

Application web progressive (PWA) pour le challenge du 1er janvier au 31 décembre 2027.

## Architecture retenue

- HTML/CSS/JavaScript sans outil de build.
- Firebase Authentication (Google) pour les comptes.
- Cloud Firestore pour les profils, validations et groupes.
- MediaPipe Pose Landmarker exécuté **dans le navigateur** pour estimer les positions du corps.
- Aucune image ou vidéo de la caméra n'est envoyée à Firebase ni à un serveur applicatif.
- GitHub Pages pour l'hébergement statique.

**Important :** le modèle MediaPipe et le code de la bibliothèque sont téléchargés depuis des CDN au premier usage. Cela télécharge des ressources logicielles, pas la vidéo. La détection nécessite une connexion internet lors du chargement initial du modèle. La PWA ne peut pas garantir le comptage hors ligne dès la première ouverture.

## 1. Créer le projet Firebase

1. Ouvre https://console.firebase.google.com/
2. Clique **Ajouter un projet**.
3. Nom du projet : `push-up-365` (ou `push-up-365-<suffixe>` si indisponible).
4. Google Analytics : facultatif, tu peux le désactiver.
5. Une fois le projet créé, ouvre **Paramètres du projet** (roue dentée) > **Général**.
6. Dans **Vos applications**, clique l'icône Web `</>`.
7. Nom de l'application : `PUSH-UP 365 Web`.
8. L'hébergement Firebase n'est pas nécessaire. Enregistre l'application.
9. Copie les valeurs de la configuration Web dans `firebase.js` :
   - `apiKey`
   - `authDomain`
   - `projectId`
   - `storageBucket`
   - `messagingSenderId`
   - `appId`

Remplace les valeurs `REMPLACER_...` dans `firebase.js`. Ne publie jamais de clé privée de compte de service. La configuration Firebase Web et l'API key du client ne sont pas des secrets d'administration ; la sécurité repose sur Authentication et les règles Firestore.

## 2. Activer Google Authentication

1. Firebase Console > **Authentication**.
2. Clique **Commencer** si nécessaire.
3. Ouvre **Sign-in method** / **Méthode de connexion**.
4. Active **Google**.
5. Choisis l'adresse e-mail d'assistance du projet.
6. Enregistre.
7. Dans Authentication > **Settings** > **Authorized domains**, ajoute le domaine exact de ton site GitHub Pages, sans `https://` ni chemin. Pour ce dépôt, ce sera généralement `TON-PSEUDO.github.io`.
8. Pendant les tests locaux, `localhost` peut être ajouté si nécessaire.

La connexion utilise une fenêtre pop-up. Sur certains navigateurs mobiles, il peut être nécessaire d'autoriser les pop-ups ou de tester depuis le site HTTPS publié.

## 3. Créer Firestore

1. Firebase Console > **Firestore Database**.
2. Clique **Créer une base de données**.
3. Choisis le mode de production.
4. Choisis une région proche des utilisateurs, par exemple `europe-west1` (Belgique) si elle est proposée.
5. Termine la création.
6. Ouvre l'onglet **Règles**.
7. Remplace tout le contenu par le fichier `firestore.rules` de ce dépôt.
8. Clique **Publier**.

Ne crée pas manuellement les collections. L'application crée les documents au premier usage.

### Structure des données créée par l'application

```text
users/{uid}
  displayName, photoURL, email
users/{uid}/days/{YYYY-MM-DD}
  date, day, count, completed, updatedAt
users/{uid}/memberships/{groupId}
  groupId, joinedAt

groups/{groupId}
  name, ownerUid, inviteCode, createdAt
groups/{groupId}/members/{uid}
  uid, displayName, joinedAt
groups/{groupId}/members/{uid}/days/{YYYY-MM-DD}
  date, day, count, completed, updatedAt

inviteCodes/{CODE}
  groupId, createdAt
```

## 4. Publier sur GitHub Pages

1. Crée un dépôt GitHub nommé `push-up-365` (ou un autre nom).
2. Décompresse l'archive.
3. Envoie **tout le contenu du dossier** à la racine du dépôt. `index.html` doit être à la racine, pas dans un sous-dossier.
4. Vérifie que `firebase.js` contient la configuration de ton projet.
5. Ouvre GitHub > dépôt > **Settings** > **Pages**.
6. Dans **Build and deployment**, sélectionne `Deploy from a branch`.
7. Branche `main`, dossier `/ (root)`, puis **Save**.
8. Attends la publication et ouvre l'URL affichée par GitHub Pages.
9. Ajoute le domaine `TON-PSEUDO.github.io` aux domaines autorisés Firebase.

La caméra nécessite un contexte sécurisé HTTPS. GitHub Pages fournit HTTPS.

## 5. Tester dans cet ordre

1. Ouvre le site publié.
2. Connecte-toi avec Google.
3. Vérifie que le profil s'affiche.
4. Ouvre Mes groupes, crée un groupe et copie le code.
5. Connecte un deuxième compte dans un autre navigateur/profil et rejoins le groupe.
6. Sur un appareil compatible, lance une séance caméra et autorise la caméra.
7. Place la caméra de profil, avec épaules, coudes, poignets et hanches visibles.
8. Vérifie le comptage avec quelques répétitions contrôlées.
9. Termine et vérifie l'enregistrement dans le calendrier et le groupe.

## 6. Limites importantes de cette V1

- Le compteur est une estimation par vision par ordinateur, pas un dispositif médical ni une preuve anti-triche. Il doit être testé sur plusieurs appareils, positions, éclairages et morphologies.
- La première version utilise les angles du coude et la visibilité des points corporels. Une caméra frontale ou un cadrage incomplet peut empêcher le comptage. Le placement de profil est recommandé.
- Les objectifs de 2027 sont activés uniquement pendant l'année 2027. Avant le 1er janvier 2027 et après le 31 décembre 2027, l'enregistrement est désactivé.
- Une journée est marquée « validée » lorsque le compte atteint l'objectif du jour. Une séance inférieure à l'objectif est enregistrée comme séance partielle, et le bouton permet de compléter une autre séance le même jour.
- Le stockage de la séance est effectué à la fin de la session. Si l'application est fermée avant l'enregistrement, le compteur de cette séance est perdu.
- Les membres d'un groupe peuvent consulter le statut quotidien des membres. Les profils et journaux personnels restent privés hors de ces vues de groupe.
- Les notifications push, suppression de compte, départ de groupe, transfert de propriété, modération et tests automatisés approfondis ne sont pas inclus dans cette V1.
- Le SDK Firebase et MediaPipe sont chargés depuis des CDN ; la connexion internet est nécessaire pour les services Firebase et le chargement initial du modèle.
- Pour une application réellement résistante aux abus, faire auditer les règles Firestore et ajouter des tests de sécurité avant une ouverture publique.

## 7. Confidentialité caméra

La caméra est activée uniquement après action explicite sur « Enregistrer ma séance ». Les images sont analysées localement par MediaPipe dans l'onglet du navigateur. Le code ne téléverse aucune image ou vidéo. À la fermeture de la séance, les pistes de la caméra sont arrêtées.

## Dépannage

- **Erreur `auth/unauthorized-domain`** : ajoute le domaine GitHub Pages dans Firebase Authentication > Settings > Authorized domains.
- **`Missing or insufficient permissions`** : republie `firestore.rules` dans Firestore > Règles.
- **Caméra refusée** : vérifie les permissions du site et utilise l'URL HTTPS.
- **Caméra non disponible** : ferme les autres applications qui utilisent la caméra et réessaie.
- **Écran vide après modification** : recharge sans cache ou change le nom de cache dans `sw.js`.
- **Connexion Google qui se ferme** : autorise les pop-ups et vérifie que Google est activé dans Firebase Authentication.

## Fichiers

- `index.html` : structure des écrans.
- `style.css` : interface responsive.
- `app.js` : navigation, authentification, groupes, validations.
- `firebase.js` : configuration et SDK Firebase.
- `counter.js` : caméra et détection locale des mouvements.
- `firestore.rules` : règles de sécurité Firestore.
- `manifest.webmanifest` : métadonnées PWA.
- `sw.js` : cache de l'application.
- `assets/icon.svg` : icône.
