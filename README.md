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
- `firebase-config.js`: your Firebase project settings.
- `firestore.rules`: the database security rules.

## 1. Create the Firebase project

1. In the [Firebase console](https://console.firebase.google.com/), create a project.
2. Build > Authentication > Get started > Sign-in method: enable **Google**.
3. Build > Firestore Database > Create database (production mode, a European location such as
   `europe-west2` London is a good choice).
4. Project settings > General > Your apps: add a **Web app**. Copy the `firebaseConfig` values.

## 2. Fill in firebase-config.js

Put the `firebaseConfig` values from step 1.4 into `firebase-config.js`. These values are safe
to publish: the data is protected by sign-in and the security rules.

## 3. Publish the security rules and create the first admin

1. In the Firebase console, go to Firestore Database > Rules, paste the whole of
   `firestore.rules` over the existing rules and click **Publish**. Do this again whenever
   `firestore.rules` changes (for example, the image feature needs the `postImages` rules).
2. Firestore Database > Data > Start collection `members`. Document ID: the admin's Google
   email in lowercase. Fields: `email` (string, same address) and `role` (string, `admin`).

No email address is stored in the code. Further members are added from the Team panel.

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

## Images

Each post can have up to 4 images, the same limit as X. Add them with the **Add images**
button, by dragging them onto the New post form, or by pasting an image into the post text
box. Cards in edit mode can add and remove images too. JPEG, PNG, WebP and GIF files up to
20 MB are accepted. A GIF is saved as a still image of its first frame.

The project is on Firebase's free Spark plan, which has no Cloud Storage, so images are
compressed in the browser and stored in Firestore instead:

- The full image is resized to at most 1600 pixels on its long side and saved as WebP (or JPEG
  where the browser cannot make WebP), at a quality that keeps it under about 700 KB of text.
  Each one is its own document in the `postImages` collection.
- A small thumbnail (320 pixels, under about 40 KB) is kept on the post itself, so the queue
  shows images without extra reads.

Click a thumbnail to open the image viewer. It loads the full image, and its **Download**
button saves the file so it can be uploaded to X when the post goes out. Removing an image in
edit mode (then saving), or removing the whole post, deletes the stored images as well.

## Link previews

When the post text contains a web link, the card shows a preview like the one X shows: the
page's image, title and description. If there are several links, the last one is used, as on
X. X does not show a link card when a post has images, so the app keeps the card but adds a
note saying so.

Previews come from [Microlink](https://microlink.io/)'s free API, which needs no account or key
but allows about 50 lookups a day. To stay within that, each preview is saved on the post and
only looked up again when the link changes, or when someone clicks **Refresh preview** on the
card. The New post form also shows a live preview while you type, and never looks up the same
link twice in one visit. Note that the link itself (not the post text) is sent to Microlink to
make the preview.

## Testing on your own computer

ES modules do not load from a file opened directly, so serve the folder over http, for example
`python -m http.server 8000` in this folder, then open http://localhost:8000.

## Data stored

Collection `posts`, one document per post:
`text`, `postDate` (YYYY-MM-DD), `status` (pending, approved or rejected), `notes`, `channel`
("x"), `owner`, `type` ("post"), `createdBy`, `createdAt`, `updatedAt`, `decidedBy`, `decidedAt`,
`images` (up to 4 entries of `id`, `thumb` (a small image as a data URL), `w`, `h`) and
`linkPreview` (`url`, `title`, `description`, `image`, `site`, `fetchedAt`).

`channel` and `type` are there so other kinds of work (for example another colleague's tasks)
can share the same queue later.

Collection `postImages`, one document per attached image, holding the full-size picture:
`postId`, `data` (the compressed image as a data URL), `w`, `h`, `createdBy`, `createdAt`.
These are created and deleted by the app but never changed. Each post stays well under
Firestore's 1 MB document limit (4 thumbnails come to about 160 KB at most).

Collection `members`, one document per person, named by their lowercase email:
`email`, `addedBy`, `addedAt`.
