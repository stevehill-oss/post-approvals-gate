# Post Approvals Gate

A small team tool for planning X (Twitter) posts. Add a post with a planned date, see it on a
month calendar, then approve or reject it with feedback notes. Changes appear live for everyone
on the team, and edits made while offline sync when the connection returns.

It is a static site (plain HTML, CSS and JavaScript, no build step) hosted on GitHub Pages, with
Firebase Authentication (Google sign-in) and Cloud Firestore as the backend.

Live address once published: https://stevehill-oss.github.io/post-approvals-gate/

## Files

- `index.html`: the page.
- `styles.css`: all styling (dark and light themes follow the device setting).
- `app.js`: the app itself.
- `firebase-config.js`: your Firebase project settings and the admin email list.
- `firestore.rules`: the database security rules.

## 1. Create the Firebase project

1. In the [Firebase console](https://console.firebase.google.com/), create a project.
2. Build > Authentication > Get started > Sign-in method: enable **Google**.
3. Build > Firestore Database > Create database (production mode, a European location such as
   `europe-west2` London is a good choice).
4. Project settings > General > Your apps: add a **Web app**. Copy the `firebaseConfig` values.

## 2. Fill in firebase-config.js

Replace every `PASTE` value with the values from step 1.4, and put the admin email address
(lowercase) in `ADMIN_EMAILS`:

```js
export const firebaseConfig = { apiKey: "...", authDomain: "your-project.firebaseapp.com", projectId: "your-project", storageBucket: "your-project.appspot.com", messagingSenderId: "...", appId: "..." };
export const ADMIN_EMAILS = ["admin@company.com"];
```

Until every `PASTE` value is replaced, the app shows a setup message instead of loading. These
values are safe to publish: the data is protected by sign-in and the security rules.

## 3. Publish the security rules

1. Open `firestore.rules` and replace `ADMIN_EMAIL_PLACEHOLDER` with the same admin email
   (lowercase). For more than one admin: `['first@company.com', 'second@company.com']`.
2. In the Firebase console, go to Firestore Database > Rules.
3. Paste the whole file over the existing rules and click **Publish**.

Keep the admin list in `firestore.rules` and `firebase-config.js` the same.

## 4. Allow the GitHub Pages address to sign in

Authentication > Settings > Authorised domains (shown as "Authorized domains" in the console) >
Add domain: `stevehill-oss.github.io`

`localhost` is already allowed, which is handy for testing.

## 5. Publish on GitHub Pages

1. Push these files to the root of the `main` branch of the `post-approvals-gate` repository.
2. On GitHub: Settings > Pages > Build and deployment > Source: **Deploy from a branch**.
3. Branch: **main**, folder: **/ (root)**, then Save.
4. After a minute or two the app is live at the address above.

## Adding people

An admin signs in and clicks **Team** in the header, then adds each colleague's Google email
address. Anyone else who signs in sees a message asking them to request access. Removing someone
takes two clicks, to avoid accidents.

## Testing on your own computer

ES modules do not load from a file opened directly, so serve the folder over http, for example
`python -m http.server 8000` in this folder, then open http://localhost:8000.

## Data stored

Collection `posts`, one document per post:
`text`, `postDate` (YYYY-MM-DD), `status` (pending, approved or rejected), `notes`, `channel`
("x"), `owner`, `type` ("post"), `createdBy`, `createdAt`, `updatedAt`, `decidedBy`, `decidedAt`.

`channel` and `type` are there so other kinds of work (for example another colleague's tasks)
can share the same queue later.

Collection `members`, one document per person, named by their lowercase email:
`email`, `addedBy`, `addedAt`.
