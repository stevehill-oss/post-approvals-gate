/*
 * Post Approvals Gate
 * A small team queue for X posts: plan a date, then approve or reject with feedback notes.
 * Plain ES module, no build step. Backend: Firebase Auth (Google sign-in) and Cloud Firestore.
 *
 * Every user-supplied value is written to the page with textContent or element properties,
 * never with innerHTML.
 */

const SDK_BASE = "https://www.gstatic.com/firebasejs/10.12.2/";

const X_LIMIT = 280;            // X character limit: warn only, never block
const HARD_LIMIT = 5000;        // matches firestore.rules (text.size() < 5000)
const MAX_CHIPS = 3;            // chips per calendar day before "+N more"
const NOTES_IDLE_MS = 1500;     // save notes after this much idle typing
const CONFIRM_MS = 4000;        // two-click confirm window
const CONNECT_NOTE_MS = 10000;  // show "Still connecting..." after this
const OFFLINE_HINT_MS = 6000;   // a write still pending after this is treated as offline
const FLASH_MS = 1800;          // highlight after jumping to a card

const STATUSES = ["pending", "approved", "rejected"];
const STATUS_LABEL = { pending: "Pending", approved: "Approved", rejected: "Rejected" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

const OFFLINE_MSG = "Could not save: you may be offline. Your change will sync when you reconnect.";
const REFUSED_MSG = "Could not save: access was refused. Ask the admin to check that your email is on the team.";

const ICONS = {
  check: "M5 12.5l4.5 4.5L19 7.5",
  cross: "M6 6l12 12M18 6L6 18",
  edit: "M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4",
  trash: "M4 7h16M10 7V4.5h4V7M6.5 7l1 13h9l1-13",
};

const $ = (id) => document.getElementById(id);
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

/* Firebase modules and handles, filled in by init() */
let fbApp = null;
let au = null;
let fs = null;
let auth = null;
let db = null;
let firebaseConfig = null;
let adminList = [];

const now = new Date();
const state = {
  user: null,
  email: "",
  isAdmin: false,
  session: false,             // true while the signed-in member view is live
  posts: new Map(),           // id -> normalised post
  postsLoaded: false,
  postsError: null,
  members: [],
  membersError: null,
  filter: "all",
  hidePast: false,
  view: { year: now.getFullYear(), month: now.getMonth() },
  editing: new Set(),         // ids of cards in edit mode
  drafts: new Map(),          // id -> { text, date } while editing
  cardsStale: false,          // a focused card skipped an update and needs one after blur
};

const cardEls = new Map();      // id -> card element (kept so focus and typing survive updates)
const notesTimers = new Map();  // id -> idle save timer
const removeArmed = new Map();  // id -> timer for the two-click remove
const memberArmed = new Map();  // member email -> timer for the two-click remove

let unsubPosts = null;
let unsubMembers = null;
let connectTimer = null;
let authGen = 0;                // bumps on every auth change so stale async work is ignored
let lastToday = todayKey();

/* Save indicator state */
let pendingWrites = 0;
let offlineTimer = null;
let savedTimer = null;
let offlineShown = false;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function makeButton(cls, text) {
  const b = h("button", cls, text);
  b.type = "button";
  return b;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "icon");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", ICONS[name]);
  svg.append(path);
  return svg;
}

function pad(n) {
  return String(n).padStart(2, "0");
}

/* Local date to "YYYY-MM-DD" (never via toISOString, which is UTC). */
function ymd(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function todayKey() {
  return ymd(new Date());
}

/* "YYYY-MM-DD" to a local Date at midnight, or null if invalid. */
function parseYmd(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return dt;
}

/* DD/MM/YYYY */
function fmtDate(d) {
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

/* "Tue 08/12/2026" */
function fmtDay(key) {
  const d = parseYmd(key);
  return d ? `${WEEKDAYS[d.getDay()]} ${fmtDate(d)}` : "No date set";
}

function toDate(ts) {
  if (!ts) return null;
  if (typeof ts.toDate === "function") return ts.toDate();
  if (ts instanceof Date) return ts;
  return null;
}

/* Counts characters by code point, so emoji count once. */
function charCount(text) {
  return [...(text || "")].length;
}

function truncate(text, max) {
  const chars = [...(text || "")];
  return chars.length > max ? chars.slice(0, max - 1).join("") + "..." : chars.join("");
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function scrollBehaviour() {
  return reduceMotion.matches ? "auto" : "smooth";
}

function restartAnimation(el, cls) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

/* ------------------------------------------------------------------ */
/* Views, toasts and the save indicator                                */
/* ------------------------------------------------------------------ */

const VIEWS = ["boot", "setup", "error", "signin", "noaccess", "app"];

function showView(name) {
  for (const v of VIEWS) $("view-" + v).hidden = v !== name;
  document.body.dataset.view = name;
}

function showBoot(text) {
  $("boot-text").textContent = text;
  showView("boot");
}

function showSetup(detail) {
  const el = $("setup-detail");
  el.hidden = !detail;
  el.textContent = detail || "";
  showView("setup");
}

function showFatal(text) {
  $("error-text").textContent = text;
  showView("error");
}

function toast(message, type = "info", ms) {
  const box = $("toasts");
  const t = h("div", `toast toast--${type}`);
  t.setAttribute("role", type === "error" ? "alert" : "status");
  t.textContent = message;
  box.append(t);
  while (box.children.length > 3) box.firstElementChild.remove();
  const life = ms || (type === "error" || type === "warn" ? 7000 : 3500);
  setTimeout(() => {
    t.classList.add("toast--out");
    t.addEventListener("animationend", () => t.remove(), { once: true });
    setTimeout(() => t.remove(), 600); // fallback when animations are off
  }, life);
}

const SAVE_TEXT = {
  idle: "",
  saving: "Saving...",
  saved: "Saved",
  offline: "Offline, will sync",
  error: "Not saved",
};

function setSaveStatus(s) {
  const el = $("save-status");
  clearTimeout(savedTimer);
  el.dataset.state = s;
  if (s !== "idle") $("save-status-text").textContent = SAVE_TEXT[s];
  if (s === "saved") {
    savedTimer = setTimeout(() => {
      if (el.dataset.state === "saved") el.dataset.state = "idle";
    }, 2500);
  }
}

function markOffline() {
  setSaveStatus("offline");
  if (!offlineShown) {
    offlineShown = true;
    toast(OFFLINE_MSG, "warn");
  }
}

function reportWriteError(err) {
  const code = (err && err.code) || "";
  console.error("Write failed", err);
  if (code === "permission-denied") {
    setSaveStatus("error");
    toast(REFUSED_MSG, "error");
  } else if (code === "unavailable" || !navigator.onLine) {
    markOffline();
  } else if (code === "not-found") {
    setSaveStatus("error");
    toast("Could not save: this item no longer exists. Someone may have removed it.", "error");
  } else {
    setSaveStatus("error");
    const msg = err && err.message ? err.message : "an unexpected error occurred.";
    toast("Could not save: " + msg, "error");
  }
}

/*
 * Wraps a Firestore write. Firestore applies the change locally at once and the promise
 * resolves when the server confirms it, so a long wait usually means we are offline.
 * Resolves to true or false and never throws.
 */
function trackWrite(promise) {
  const gen = authGen;
  pendingWrites += 1;
  setSaveStatus("saving");
  clearTimeout(offlineTimer);
  if (!navigator.onLine) {
    markOffline();
  } else {
    offlineTimer = setTimeout(() => {
      if (pendingWrites > 0 && gen === authGen) markOffline();
    }, OFFLINE_HINT_MS);
  }
  return Promise.resolve(promise).then(
    () => {
      if (gen !== authGen) return true;
      pendingWrites = Math.max(0, pendingWrites - 1);
      if (pendingWrites === 0) {
        clearTimeout(offlineTimer);
        if (offlineShown) {
          offlineShown = false;
          toast("Back online. Your changes have synced.", "success");
        }
        setSaveStatus("saved");
      }
      return true;
    },
    (err) => {
      if (gen !== authGen) return false;
      pendingWrites = Math.max(0, pendingWrites - 1);
      if (pendingWrites === 0) clearTimeout(offlineTimer);
      reportWriteError(err);
      return false;
    }
  );
}

/* Runs a write call, catching errors thrown synchronously by the SDK too. */
function safeWrite(fn) {
  let p;
  try {
    p = fn();
  } catch (err) {
    p = Promise.reject(err);
  }
  return trackWrite(p);
}

/* ------------------------------------------------------------------ */
/* Start-up                                                            */
/* ------------------------------------------------------------------ */

function configMissing(cfg, admins) {
  if (!cfg || typeof cfg !== "object") return true;
  const required = ["apiKey", "authDomain", "projectId", "appId"];
  for (const key of required) {
    if (typeof cfg[key] !== "string" || !cfg[key].trim()) return true;
  }
  for (const value of Object.values(cfg)) {
    if (typeof value === "string" && value.includes("PASTE")) return true;
  }
  if (!Array.isArray(admins)) return true;
  return admins.some((e) => String(e).includes("PASTE"));
}

async function init() {
  wireStaticUi();
  renderCalendar(false);

  let cfgModule;
  try {
    cfgModule = await import("./firebase-config.js");
  } catch (err) {
    console.error(err);
    showSetup("firebase-config.js could not be read. Check the file for a typing mistake, then reload.");
    return;
  }
  firebaseConfig = cfgModule.firebaseConfig;
  if (configMissing(firebaseConfig, cfgModule.ADMIN_EMAILS)) {
    showSetup("");
    return;
  }
  adminList = cfgModule.ADMIN_EMAILS
    .map((e) => String(e).trim().toLowerCase())
    .filter(Boolean);

  try {
    [fbApp, au, fs] = await Promise.all([
      import(SDK_BASE + "firebase-app.js"),
      import(SDK_BASE + "firebase-auth.js"),
      import(SDK_BASE + "firebase-firestore.js"),
    ]);
  } catch (err) {
    console.error(err);
    showFatal("The app could not load its services. Check your connection, then reload the page.");
    return;
  }

  try {
    const app = fbApp.initializeApp(firebaseConfig);
    auth = au.getAuth(app);
    try {
      db = fs.initializeFirestore(app, {
        localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }),
      });
    } catch (err) {
      console.warn("Offline cache unavailable, using the default Firestore setup.", err);
      db = fs.getFirestore(app);
    }
  } catch (err) {
    console.error(err);
    showFatal("Firebase could not start. Check the values in firebase-config.js. Details: " +
      (err && err.message ? err.message : String(err)));
    return;
  }

  au.getRedirectResult(auth).catch(handleSignInError);
  au.onAuthStateChanged(auth, onAuthChange);
}

function wireStaticUi() {
  $("signin-btn").addEventListener("click", signIn);
  $("signout-btn").addEventListener("click", signOutNow);
  $("noaccess-signout").addEventListener("click", signOutNow);
  $("noaccess-retry").addEventListener("click", () => {
    if (state.user) checkAccess(authGen);
  });
  $("reload-btn").addEventListener("click", () => location.reload());

  $("add-form").addEventListener("submit", onAddSubmit);
  $("post-text").addEventListener("input", () => {
    updateAddCounter();
    hideAddError();
  });
  $("post-text").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $("add-btn").click();
    }
  });
  $("post-date").addEventListener("change", onFormDateChange);
  $("post-date").addEventListener("input", onFormDateChange);

  $("cal-prev").addEventListener("click", () => shiftMonth(-1));
  $("cal-next").addEventListener("click", () => shiftMonth(1));
  $("cal-today").addEventListener("click", goToToday);
  $("cal-grid").addEventListener("click", onCalendarClick);

  for (const tab of document.querySelectorAll(".tab")) {
    tab.addEventListener("click", () => setFilter(tab.dataset.filter));
  }
  $("hide-past").addEventListener("change", (e) => {
    state.hidePast = e.target.checked;
    renderCounts();
    renderCards();
  });

  $("post-list").addEventListener("focusout", onListFocusOut);

  const dlg = $("team-dialog");
  $("team-btn").addEventListener("click", openTeam);
  $("team-close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) dlg.close(); // click on the backdrop
  });
  dlg.addEventListener("close", disarmMembers);
  $("member-form").addEventListener("submit", onAddMember);
  $("member-email").addEventListener("input", () => {
    $("member-form-error").hidden = true;
  });
  $("member-list").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-member-id]");
    if (btn) onMemberRemove(btn.dataset.memberId);
  });

  window.addEventListener("offline", () => {
    if (state.session && !offlineShown) {
      offlineShown = true;
      setSaveStatus("offline");
      toast("You are offline. Changes stay on this device and sync when you reconnect.", "warn");
    }
  });
  window.addEventListener("online", () => {
    if (!state.session) return;
    if (pendingWrites > 0) {
      setSaveStatus("saving");
    } else if (offlineShown) {
      offlineShown = false;
      setSaveStatus("idle");
      toast("Back online.", "success");
    }
  });

  // Keep "today", past markers and the calendar right if the page stays open past midnight.
  setInterval(() => {
    const t = todayKey();
    if (t !== lastToday) {
      lastToday = t;
      if (state.session && state.postsLoaded) renderData();
    }
  }, 60000);
}

/* ------------------------------------------------------------------ */
/* Auth and access                                                     */
/* ------------------------------------------------------------------ */

function handleSignInError(err) {
  const code = (err && err.code) || "";
  if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request" ||
      code === "auth/user-cancelled") {
    return;
  }
  console.error("Sign-in failed", err);
  if (code === "auth/unauthorized-domain") {
    toast("Sign-in is not allowed on this web address yet. Add it to the authorised domains in the Firebase Authentication settings.", "error");
  } else if (code === "auth/network-request-failed") {
    toast("Could not reach Google to sign in. Check your connection and try again.", "error");
  } else {
    toast("Sign-in did not work: " + ((err && err.message) || code || "unknown error"), "error");
  }
}

async function signIn() {
  if (!auth) return;
  const btn = $("signin-btn");
  btn.disabled = true;
  const provider = new au.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    await au.signInWithPopup(auth, provider);
  } catch (err) {
    const code = (err && err.code) || "";
    if (code === "auth/popup-blocked" || code === "auth/operation-not-supported-in-this-environment") {
      try {
        await au.signInWithRedirect(auth, provider);
        return;
      } catch (err2) {
        handleSignInError(err2);
      }
    } else {
      handleSignInError(err);
    }
  } finally {
    btn.disabled = false;
  }
}

async function signOutNow() {
  if (!auth) return;
  // Blur first so a notes field being typed in saves before the session ends.
  const active = document.activeElement;
  if (active && typeof active.blur === "function") active.blur();
  try {
    await au.signOut(auth);
  } catch (err) {
    console.error(err);
    toast("Could not sign out: " + ((err && err.message) || "unknown error"), "error");
  }
}

async function onAuthChange(user) {
  const gen = ++authGen;
  teardownSession();
  state.user = user || null;
  state.email = user && user.email ? user.email.trim().toLowerCase() : "";
  state.isAdmin = false;
  renderHeader();
  if (!user) {
    showView("signin");
    return;
  }
  await checkAccess(gen);
}

async function checkAccess(gen) {
  showBoot("Checking your access...");
  const email = state.email;
  let member = false;
  if (email && adminList.includes(email)) {
    state.isAdmin = true;
    member = true;
  } else if (email && !email.includes("/")) {
    try {
      const snap = await fs.getDoc(fs.doc(db, "members", email));
      member = snap.exists();
      // Admins are marked on their own member document (role: "admin"), set in the console.
      if (member && snap.data() && snap.data().role === "admin") state.isAdmin = true;
    } catch (err) {
      if (gen !== authGen) return;
      if (err && err.code === "permission-denied") {
        member = false;
      } else {
        console.error("Access check failed", err);
        showNoAccess(true);
        return;
      }
    }
  }
  if (gen !== authGen || state.session) return;
  if (!member) {
    showNoAccess(false);
    return;
  }
  startSession();
}

function showNoAccess(isError) {
  $("noaccess-email").textContent = state.email || (state.user && state.user.displayName) || "this account";
  $("noaccess-text").hidden = isError;
  $("noaccess-error").hidden = !isError;
  $("noaccess-retry").hidden = !isError;
  showView("noaccess");
}

function renderHeader() {
  const u = state.user;
  $("user-chip").hidden = !u;
  $("signout-btn").hidden = !u;
  $("team-btn").hidden = !(u && state.isAdmin && state.session);
  if (u) {
    const name = (u.displayName || u.email || "Signed in").trim();
    $("user-name").textContent = name;
    $("user-avatar").textContent = ([...name][0] || "?").toUpperCase();
    $("user-chip").title = u.email || name;
  } else {
    $("user-name").textContent = "";
    $("user-avatar").textContent = "";
  }
}

function startSession() {
  state.session = true;
  const n = new Date();
  state.view = { year: n.getFullYear(), month: n.getMonth() };
  showView("app");
  renderHeader();

  $("list-skeleton").hidden = false;
  $("connect-note").hidden = true;
  $("list-error").hidden = true;
  $("list-empty").hidden = true;
  renderCounts();
  renderCalendar(false);
  updateAddCounter();
  updateDateHint();

  connectTimer = setTimeout(() => {
    if (state.session && !state.postsLoaded && !state.postsError) $("connect-note").hidden = false;
  }, CONNECT_NOTE_MS);

  const q = fs.query(fs.collection(db, "posts"), fs.orderBy("postDate"));
  unsubPosts = fs.onSnapshot(q, { includeMetadataChanges: true }, onPostsSnapshot, onPostsError);

  if (state.isAdmin) {
    unsubMembers = fs.onSnapshot(fs.collection(db, "members"), onMembersSnapshot, onMembersError);
  }
}

/* Stops listeners and clears everything from the previous user. */
function teardownSession() {
  state.session = false;
  if (unsubPosts) {
    unsubPosts();
    unsubPosts = null;
  }
  if (unsubMembers) {
    unsubMembers();
    unsubMembers = null;
  }
  clearTimeout(connectTimer);
  for (const t of notesTimers.values()) clearTimeout(t);
  notesTimers.clear();
  for (const t of removeArmed.values()) clearTimeout(t);
  removeArmed.clear();
  for (const t of memberArmed.values()) clearTimeout(t);
  memberArmed.clear();

  state.posts = new Map();
  state.postsLoaded = false;
  state.postsError = null;
  state.members = [];
  state.membersError = null;
  state.editing.clear();
  state.drafts.clear();
  state.cardsStale = false;
  state.filter = "all";
  syncFilterTabs();

  cardEls.clear();
  $("post-list").replaceChildren();
  $("list-empty").hidden = true;
  $("list-error").hidden = true;
  $("connect-note").hidden = true;
  $("member-list").replaceChildren();

  pendingWrites = 0;
  offlineShown = false;
  clearTimeout(offlineTimer);
  setSaveStatus("idle");

  const dlg = $("team-dialog");
  if (dlg.open) dlg.close();
}

/* ------------------------------------------------------------------ */
/* Posts data                                                          */
/* ------------------------------------------------------------------ */

function normalisePost(id, d) {
  return {
    id,
    text: typeof d.text === "string" ? d.text : "",
    postDate: typeof d.postDate === "string" ? d.postDate : "",
    status: STATUSES.includes(d.status) ? d.status : "pending",
    notes: typeof d.notes === "string" ? d.notes : "",
    decidedBy: typeof d.decidedBy === "string" ? d.decidedBy : "",
    decidedAt: toDate(d.decidedAt),
    createdAt: toDate(d.createdAt),
    createdBy: typeof d.createdBy === "string" ? d.createdBy : "",
  };
}

function onPostsSnapshot(snap) {
  if (!state.session) return;
  if (!state.postsLoaded) {
    // An empty answer from an empty local cache is not the real answer yet: keep the skeleton.
    if (snap.empty && snap.metadata.fromCache) return;
  } else if (snap.docChanges().length === 0) {
    return; // metadata-only change, nothing to redraw
  }

  const next = new Map();
  snap.forEach((docSnap) => {
    next.set(docSnap.id, normalisePost(docSnap.id, docSnap.data({ serverTimestamps: "estimate" })));
  });
  state.posts = next;
  state.postsError = null;
  $("list-error").hidden = true;

  if (!state.postsLoaded) {
    state.postsLoaded = true;
    clearTimeout(connectTimer);
    $("list-skeleton").hidden = true;
    $("connect-note").hidden = true;
  }
  renderData();
}

function onPostsError(err) {
  console.error("Posts listener failed", err);
  clearTimeout(connectTimer);
  state.postsError = err;
  $("list-skeleton").hidden = true;
  $("connect-note").hidden = true;
  $("list-empty").hidden = true;
  const box = $("list-error");
  box.hidden = false;
  if (err && err.code === "permission-denied") {
    box.textContent = "Access to the post queue was refused. Ask the admin to check that your email is on the team and that the database rules are published.";
  } else {
    box.textContent = "The post queue could not be loaded. Reload the page to try again. Details: " +
      ((err && err.message) || "unknown error");
  }
}

function createdMs(p) {
  return p.createdAt ? p.createdAt.getTime() : Number.MAX_SAFE_INTEGER;
}

function sortedPosts() {
  return [...state.posts.values()].sort((a, b) => {
    if (a.postDate !== b.postDate) return a.postDate < b.postDate ? -1 : 1;
    const t = createdMs(a) - createdMs(b);
    if (t !== 0) return t;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/* Posts after the "Hide past dates" toggle, before the status filter. */
function postsInScope() {
  const tk = todayKey();
  const all = sortedPosts();
  return state.hidePast ? all.filter((p) => p.postDate >= tk) : all;
}

function visiblePosts() {
  const scoped = postsInScope();
  return state.filter === "all" ? scoped : scoped.filter((p) => p.status === state.filter);
}

function renderData() {
  renderCounts();
  renderCards();
  renderCalendar(false);
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

function setFilter(filter) {
  if (!["all", ...STATUSES].includes(filter)) return;
  state.filter = filter;
  syncFilterTabs();
  renderCards();
}

function syncFilterTabs() {
  for (const tab of document.querySelectorAll(".tab")) {
    tab.setAttribute("aria-pressed", String(tab.dataset.filter === state.filter));
  }
}

function renderCounts() {
  const scoped = postsInScope();
  const counts = { all: scoped.length, pending: 0, approved: 0, rejected: 0 };
  for (const p of scoped) counts[p.status] += 1;
  for (const el of document.querySelectorAll("[data-count]")) {
    el.textContent = String(counts[el.dataset.count] || 0);
  }
}

/* ------------------------------------------------------------------ */
/* Post cards                                                          */
/* ------------------------------------------------------------------ */

/* The card holding a focused notes or edit field: it must not be redrawn or moved. */
function getProtectedCard() {
  const a = document.activeElement;
  if (!a || typeof a.matches !== "function") return null;
  if (!a.matches(".notes, .edit-text, .edit-date")) return null;
  return a.closest(".card");
}

function renderCards() {
  const list = $("post-list");
  if (!state.session || !state.postsLoaded || state.postsError) return;

  const protectedCard = getProtectedCard();
  const visible = visiblePosts();
  state.cardsStale = false;

  const desired = [];
  for (const p of visible) {
    let card = cardEls.get(p.id);
    if (!card) {
      card = createCard(p.id);
      cardEls.set(p.id, card);
    }
    if (card === protectedCard) {
      state.cardsStale = true;
    } else {
      patchCard(card, p);
    }
    desired.push(card);
  }

  // Put cards in order with as few moves as possible, never moving the focused card
  // (moving a node takes focus away from it).
  let entering = 0;
  let ref = list.firstElementChild;
  for (const card of desired) {
    if (card === ref) {
      ref = ref.nextElementSibling;
      continue;
    }
    if (card === protectedCard) {
      state.cardsStale = true;
      continue;
    }
    if (!card.isConnected) {
      card.style.setProperty("--stagger", String(Math.min(entering, 10)));
      card.classList.add("card--enter");
      entering += 1;
    }
    list.insertBefore(card, ref);
  }

  const keep = new Set(desired);
  for (const child of [...list.children]) {
    if (keep.has(child)) continue;
    if (child === protectedCard) {
      state.cardsStale = true;
      continue;
    }
    child.remove();
    child.classList.remove("card--enter", "card--flash");
  }

  // Forget cards whose posts were deleted.
  for (const [id, card] of cardEls) {
    if (state.posts.has(id) || card === protectedCard) continue;
    if (state.editing.has(id)) {
      toast("A post you were editing was removed by someone else.", "warn");
    }
    card.remove();
    cardEls.delete(id);
    forgetCardState(id);
  }

  renderEmpty(list.children.length);
}

function forgetCardState(id) {
  state.editing.delete(id);
  state.drafts.delete(id);
  clearTimeout(notesTimers.get(id));
  notesTimers.delete(id);
  clearTimeout(removeArmed.get(id));
  removeArmed.delete(id);
}

function renderEmpty(shownCount) {
  const box = $("list-empty");
  if (!state.postsLoaded || state.postsError || shownCount > 0) {
    box.hidden = true;
    return;
  }
  let title;
  let text;
  if (state.posts.size === 0) {
    title = "The queue is empty";
    text = "Write a post, pick a planned date and add it to the queue. It will show here and on the calendar, ready for a decision.";
  } else if (state.filter === "all") {
    title = "Nothing coming up";
    text = "Every post in the queue has a past date. Switch off Hide past dates to see them.";
  } else if (state.filter === "pending") {
    title = "Nothing waiting for a decision";
    text = "All caught up. New posts appear here until someone approves or rejects them.";
  } else if (state.filter === "approved") {
    title = "No approved posts yet";
    text = "Approve a post and it will be listed here.";
  } else {
    title = "No rejected posts";
    text = "Posts sent back with feedback will be listed here.";
  }
  if (state.hidePast && state.posts.size > 0 && state.filter !== "all") {
    text += " Past dates are hidden at the moment.";
  }
  $("empty-title").textContent = title;
  $("empty-text").textContent = text;
  if (box.hidden) {
    box.hidden = false;
    restartAnimation(box, "empty--in");
  }
}

function createCard(id) {
  const card = h("article", "card glass");
  card.dataset.id = id;
  card.tabIndex = -1;

  const head = h("div", "card-head");
  const date = h("time", "card-date");
  const pastTag = h("span", "past-tag", "Past date");
  const pill = h("span", "pill");
  const count = h("span", "card-count");
  head.append(date, pastTag, pill, count);

  const text = h("p", "card-text");

  // Inline edit area
  const edit = h("div", "card-edit");
  edit.hidden = true;
  const editTextId = `edit-text-${id}`;
  const editDateId = `edit-date-${id}`;
  const editTextLabel = h("label", "label", "Post text");
  editTextLabel.htmlFor = editTextId;
  const editText = h("textarea", "field edit-text");
  editText.id = editTextId;
  editText.rows = 5;
  const editMeta = h("div", "form-meta");
  const editCount = h("span", "counter");
  editMeta.append(editCount);
  const editDateLabel = h("label", "label", "Planned date");
  editDateLabel.htmlFor = editDateId;
  const editDateRow = h("div", "date-row");
  const editDate = h("input", "field field--date edit-date");
  editDate.type = "date";
  editDate.id = editDateId;
  const editDateHint = h("span", "date-hint");
  editDateRow.append(editDate, editDateHint);
  const editNote = h("p", "edit-note");
  const editActions = h("div", "edit-actions");
  const saveBtn = makeButton("btn btn--primary btn--sm", "Save changes");
  const cancelBtn = makeButton("btn btn--ghost btn--sm", "Cancel");
  editActions.append(saveBtn, cancelBtn);
  edit.append(editTextLabel, editText, editMeta, editDateLabel, editDateRow, editNote, editActions);

  // Notes
  const notesWrap = h("div", "notes-wrap");
  const notesId = `notes-${id}`;
  const notesLabel = h("label", "label", "Notes");
  notesLabel.htmlFor = notesId;
  const notes = h("textarea", "field notes");
  notes.id = notesId;
  notes.rows = 2;
  notes.placeholder = "Feedback or changes needed. Saves automatically.";
  notesWrap.append(notesLabel, notes);

  const decided = h("p", "decided");

  // Actions
  const actions = h("div", "card-actions");
  const approveBtn = makeButton("btn btn--approve btn--sm");
  const approveLabel = h("span", null, "Approve");
  approveBtn.append(icon("check"), approveLabel);
  const rejectBtn = makeButton("btn btn--reject btn--sm");
  const rejectLabel = h("span", null, "Reject");
  rejectBtn.append(icon("cross"), rejectLabel);
  const spacer = h("span", "spacer");
  const editBtn = makeButton("btn btn--ghost btn--sm");
  editBtn.append(icon("edit"), h("span", null, "Edit"));
  const removeBtn = makeButton("btn btn--ghost btn--sm btn--remove");
  const removeLabel = h("span", null, "Remove");
  removeBtn.append(icon("trash"), removeLabel);
  actions.append(approveBtn, rejectBtn, spacer, editBtn, removeBtn);

  card.append(head, text, edit, notesWrap, decided, actions);

  card._r = {
    date, pastTag, pill, count, text, edit, editText, editCount, editDate, editDateHint, editNote,
    notes, decided, approveBtn, approveLabel, rejectBtn, rejectLabel, editBtn, removeBtn, removeLabel,
  };

  approveBtn.addEventListener("click", () => setStatus(id, "approved"));
  rejectBtn.addEventListener("click", () => setStatus(id, "rejected"));
  editBtn.addEventListener("click", () => startEdit(id));
  removeBtn.addEventListener("click", () => onRemoveClick(id));
  saveBtn.addEventListener("click", () => saveEdit(id));
  cancelBtn.addEventListener("click", () => cancelEdit(id));

  editText.addEventListener("input", () => {
    const dr = state.drafts.get(id);
    if (dr) dr.text = editText.value;
    updateEditCount(card);
  });
  const onEditDate = () => {
    const dr = state.drafts.get(id);
    if (dr) dr.date = editDate.value;
    editDateHint.textContent = parseYmd(editDate.value) ? fmtDay(editDate.value) : "";
  };
  editDate.addEventListener("input", onEditDate);
  editDate.addEventListener("change", onEditDate);
  const onEditKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      cancelEdit(id);
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      saveEdit(id);
    }
  };
  editText.addEventListener("keydown", onEditKey);
  editDate.addEventListener("keydown", onEditKey);

  notes.addEventListener("input", () => {
    clearTimeout(notesTimers.get(id));
    notesTimers.set(id, setTimeout(() => {
      notesTimers.delete(id);
      saveNotes(id, notes.value);
    }, NOTES_IDLE_MS));
  });
  notes.addEventListener("blur", () => {
    clearTimeout(notesTimers.get(id));
    notesTimers.delete(id);
    saveNotes(id, notes.value);
  });

  card.addEventListener("animationend", (e) => {
    if (e.target === card) card.classList.remove("card--enter");
  });

  return card;
}

/* Updates a card in place. Never replaces child nodes, so buttons and fields keep focus. */
function patchCard(card, p) {
  const r = card._r;
  card.dataset.status = p.status;

  r.date.textContent = fmtDay(p.postDate);
  r.date.dateTime = p.postDate;
  r.pastTag.hidden = !(p.postDate && p.postDate < todayKey());

  r.pill.textContent = STATUS_LABEL[p.status];
  r.pill.className = `pill pill--${p.status}`;

  const n = charCount(p.text);
  r.count.textContent = `${n} / ${X_LIMIT}`;
  r.count.classList.toggle("over", n > X_LIMIT);
  r.count.title = n > X_LIMIT ? "Over the 280 character limit for a single post" : "";

  r.text.textContent = p.text || "(no text)";
  r.text.classList.toggle("card-text--empty", !p.text);

  if (document.activeElement !== r.notes && r.notes.value !== p.notes) {
    r.notes.value = p.notes;
  }

  const approved = p.status === "approved";
  const rejected = p.status === "rejected";
  // Labels stay fixed; aria-pressed and the colour show which decision is active.
  r.approveBtn.setAttribute("aria-pressed", String(approved));
  r.rejectBtn.setAttribute("aria-pressed", String(rejected));
  r.approveBtn.title = approved ? "Click again to return this post to pending" : "Approve this post";
  r.rejectBtn.title = rejected ? "Click again to return this post to pending" : "Reject this post";

  if (p.status !== "pending" && p.decidedBy) {
    r.decided.hidden = false;
    r.decided.textContent = `Decided by ${p.decidedBy}` + (p.decidedAt ? ` on ${fmtDate(p.decidedAt)}` : "");
  } else {
    r.decided.hidden = true;
    r.decided.textContent = "";
  }

  const editing = state.editing.has(p.id);
  r.text.hidden = editing;
  r.edit.hidden = !editing;
  r.editBtn.hidden = editing;
  if (editing) {
    const dr = state.drafts.get(p.id) || { text: p.text, date: p.postDate };
    if (r.editText.value !== dr.text) r.editText.value = dr.text;
    if (r.editDate.value !== dr.date) r.editDate.value = dr.date;
    r.editDateHint.textContent = parseYmd(dr.date) ? fmtDay(dr.date) : "";
    r.editNote.hidden = p.status === "pending";
    r.editNote.textContent = p.status === "pending" ? "" :
      `This post is ${p.status}. Saving changes will return it to pending for a fresh decision.`;
    updateEditCount(card);
  }

  const armed = removeArmed.has(p.id);
  r.removeLabel.textContent = armed ? "Click again to remove" : "Remove";
  r.removeBtn.classList.toggle("btn--armed", armed);
}

function updateEditCount(card) {
  const r = card._r;
  const n = charCount(r.editText.value);
  r.editCount.textContent = `${n} / ${X_LIMIT}`;
  r.editCount.classList.toggle("over", n > X_LIMIT);
}

/* Redraws one card unless it is being typed in. */
function refreshCard(id) {
  const card = cardEls.get(id);
  const p = state.posts.get(id);
  if (!card || !p) return;
  if (card === getProtectedCard()) {
    state.cardsStale = true;
    return;
  }
  patchCard(card, p);
}

function onListFocusOut(e) {
  if (!e.target.matches(".notes, .edit-text, .edit-date")) return;
  // Wait until focus has landed somewhere new, then apply any update that was held back.
  setTimeout(() => {
    if (state.cardsStale && state.session) renderCards();
  }, 0);
}

/* ------------------------------------------------------------------ */
/* Post actions                                                        */
/* ------------------------------------------------------------------ */

function postRef(id) {
  return fs.doc(db, "posts", id);
}

function saveNotes(id, value) {
  if (!state.session) return;
  const p = state.posts.get(id);
  if (!p || value === p.notes) return;
  p.notes = value; // local copy, so a redraw before the snapshot shows the new text
  safeWrite(() => fs.updateDoc(postRef(id), { notes: value, updatedAt: fs.serverTimestamp() }));
}

function setStatus(id, target) {
  if (!state.session) return;
  const p = state.posts.get(id);
  if (!p) return;
  const next = p.status === target ? "pending" : target;
  const decided = next !== "pending";
  safeWrite(() => fs.updateDoc(postRef(id), {
    status: next,
    decidedBy: decided ? state.email : null,
    decidedAt: decided ? fs.serverTimestamp() : null,
    updatedAt: fs.serverTimestamp(),
  }));
}

function startEdit(id) {
  const p = state.posts.get(id);
  const card = cardEls.get(id);
  if (!p || !card) return;
  disarmRemove(id);
  state.editing.add(id);
  state.drafts.set(id, { text: p.text, date: p.postDate });
  patchCard(card, p);
  const ta = card._r.editText;
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

function exitEdit(id) {
  state.editing.delete(id);
  state.drafts.delete(id);
  const card = cardEls.get(id);
  const p = state.posts.get(id);
  if (card && p) {
    patchCard(card, p);
    card._r.editBtn.focus({ preventScroll: true });
  }
  // A held-back update may be waiting now that the fields are gone.
  if (state.cardsStale) renderCards();
}

function cancelEdit(id) {
  exitEdit(id);
}

function saveEdit(id) {
  if (!state.session) return;
  const p = state.posts.get(id);
  const card = cardEls.get(id);
  if (!p || !card) {
    toast("This post no longer exists. Someone may have removed it.", "warn");
    state.editing.delete(id);
    state.drafts.delete(id);
    return;
  }
  const r = card._r;
  const text = r.editText.value.trim();
  const date = r.editDate.value;
  if (!text) {
    toast("The post text cannot be empty.", "error");
    r.editText.focus();
    return;
  }
  if (!parseYmd(date)) {
    toast("Pick a planned date for this post.", "error");
    r.editDate.focus();
    return;
  }
  if (charCount(text) >= HARD_LIMIT) {
    toast(`Posts must be under ${HARD_LIMIT} characters.`, "error");
    r.editText.focus();
    return;
  }

  const changed = text !== p.text || date !== p.postDate;
  if (!changed) {
    exitEdit(id);
    return;
  }

  const wasStatus = p.status;
  const update = { text, postDate: date, updatedAt: fs.serverTimestamp() };
  if (wasStatus !== "pending") {
    update.status = "pending";
    update.decidedBy = null;
    update.decidedAt = null;
  }

  // Update the local copy first so the card does not flash the old text.
  p.text = text;
  p.postDate = date;
  if (wasStatus !== "pending") {
    p.status = "pending";
    p.decidedBy = "";
    p.decidedAt = null;
  }
  exitEdit(id);
  renderData();

  safeWrite(() => fs.updateDoc(postRef(id), update));
  if (wasStatus !== "pending") {
    toast(`Changes saved. This post was ${wasStatus}, so it is back to pending for a fresh decision.`, "info", 6000);
  }
}

function disarmRemove(id) {
  if (!removeArmed.has(id)) return;
  clearTimeout(removeArmed.get(id));
  removeArmed.delete(id);
  refreshCard(id);
}

function onRemoveClick(id) {
  if (!state.session) return;
  if (removeArmed.has(id)) {
    clearTimeout(removeArmed.get(id));
    removeArmed.delete(id);
    state.editing.delete(id);
    state.drafts.delete(id);
    refreshCard(id);
    safeWrite(() => fs.deleteDoc(postRef(id))).then((ok) => {
      if (ok) toast("Post removed.", "success");
    });
    return;
  }
  removeArmed.set(id, setTimeout(() => {
    removeArmed.delete(id);
    refreshCard(id);
  }, CONFIRM_MS));
  refreshCard(id);
}

/* ------------------------------------------------------------------ */
/* Add form                                                            */
/* ------------------------------------------------------------------ */

function updateAddCounter() {
  const n = charCount($("post-text").value);
  const counter = $("post-count");
  counter.textContent = `${n} / ${X_LIMIT}`;
  counter.classList.toggle("over", n > X_LIMIT);
  $("post-limit-hint").hidden = n <= X_LIMIT;
}

function updateDateHint() {
  const v = $("post-date").value;
  $("post-date-hint").textContent = parseYmd(v) ? fmtDay(v) : "";
}

function onFormDateChange() {
  updateDateHint();
  hideAddError();
  const d = parseYmd($("post-date").value);
  if (d && (d.getFullYear() !== state.view.year || d.getMonth() !== state.view.month)) {
    state.view = { year: d.getFullYear(), month: d.getMonth() };
    renderCalendar(true);
  } else {
    renderCalendar(false);
  }
}

function showAddError(message, focusEl) {
  const el = $("add-error");
  el.textContent = message;
  el.hidden = false;
  if (focusEl) focusEl.focus();
}

function hideAddError() {
  $("add-error").hidden = true;
}

async function onAddSubmit(e) {
  e.preventDefault();
  if (!state.session) return;
  const textEl = $("post-text");
  const dateEl = $("post-date");
  const text = textEl.value.trim();
  const date = dateEl.value;

  if (!text) {
    showAddError("Write the post text first.", textEl);
    return;
  }
  if (!parseYmd(date)) {
    showAddError("Pick a planned date.", dateEl);
    return;
  }
  if (charCount(text) >= HARD_LIMIT) {
    showAddError(`Posts must be under ${HARD_LIMIT} characters.`, textEl);
    return;
  }
  hideAddError();

  const data = {
    text,
    postDate: date,
    status: "pending",
    notes: "",
    channel: "x",
    owner: state.email,
    type: "post",
    createdBy: state.email,
    createdAt: fs.serverTimestamp(),
    updatedAt: fs.serverTimestamp(),
    decidedBy: null,
    decidedAt: null,
  };

  // Firestore accepts the write locally straight away, so clear the form now (this also
  // stops double adds while offline). If the server refuses it, the text is put back.
  const pending = safeWrite(() => fs.setDoc(fs.doc(fs.collection(db, "posts")), data));
  textEl.value = "";
  dateEl.value = "";
  updateAddCounter();
  updateDateHint();
  const d = parseYmd(date);
  if (d.getFullYear() !== state.view.year || d.getMonth() !== state.view.month) {
    state.view = { year: d.getFullYear(), month: d.getMonth() };
    renderCalendar(true);
  } else {
    renderCalendar(false);
  }
  toast(`Added to the queue for ${fmtDay(date)}.`, "success");

  const ok = await pending;
  if (!ok && state.session && !textEl.value && !dateEl.value) {
    textEl.value = text;
    dateEl.value = date;
    updateAddCounter();
    updateDateHint();
    renderCalendar(false);
  }
}

/* ------------------------------------------------------------------ */
/* Calendar                                                            */
/* ------------------------------------------------------------------ */

function shiftMonth(delta) {
  const d = new Date(state.view.year, state.view.month + delta, 1);
  state.view = { year: d.getFullYear(), month: d.getMonth() };
  renderCalendar(true);
}

function goToToday() {
  const n = new Date();
  const same = n.getFullYear() === state.view.year && n.getMonth() === state.view.month;
  state.view = { year: n.getFullYear(), month: n.getMonth() };
  renderCalendar(!same);
}

function dayLabel(key, list) {
  let label = fmtDay(key);
  if (key === todayKey()) label += ", today";
  if (list.length) {
    const parts = STATUSES
      .map((s) => [s, list.filter((p) => p.status === s).length])
      .filter(([, n]) => n > 0)
      .map(([s, n]) => `${n} ${s}`);
    label += `: ${plural(list.length, "post")} (${parts.join(", ")})`;
  }
  return label + ". Plan a post for this date.";
}

function buildDots(list) {
  const wrap = h("span", "cal-dots");
  wrap.setAttribute("aria-hidden", "true");
  for (const s of STATUSES) {
    if (list.some((p) => p.status === s)) wrap.append(h("span", `dot dot--${s}`));
  }
  wrap.append(h("span", "dot-count", String(list.length)));
  return wrap;
}

function renderCalendar(animate) {
  const grid = $("cal-grid");
  const { year, month } = state.view;
  $("cal-title").textContent = `${MONTHS[month]} ${year}`;

  const active = document.activeElement;
  const focusKey = active && grid.contains(active) ? active.dataset.focusKey : null;

  const byDate = new Map();
  for (const p of sortedPosts()) {
    if (!byDate.has(p.postDate)) byDate.set(p.postDate, []);
    byDate.get(p.postDate).push(p);
  }

  const tk = todayKey();
  const selected = $("post-date").value;
  const offset = (new Date(year, month, 1).getDay() + 6) % 7; // Monday first
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const weeks = Math.max(5, Math.ceil((offset + daysInMonth) / 7));

  const frag = document.createDocumentFragment();
  for (let i = 0; i < weeks * 7; i++) {
    // Built from parts in local time, so month ends and clock changes are handled.
    const d = new Date(year, month, 1 - offset + i);
    const key = ymd(d);
    const list = byDate.get(key) || [];

    const cell = h("div", "cal-cell");
    if (d.getMonth() !== month) cell.classList.add("cal-cell--out");
    if (key === tk) cell.classList.add("cal-cell--today");
    if (key < tk) cell.classList.add("cal-cell--past");
    if (key === selected) cell.classList.add("cal-cell--selected");
    if (list.length) cell.classList.add("cal-cell--busy");

    const dayBtn = makeButton("cal-day");
    dayBtn.dataset.date = key;
    dayBtn.dataset.focusKey = `day-${key}`;
    dayBtn.setAttribute("aria-label", dayLabel(key, list));
    if (key === tk) dayBtn.setAttribute("aria-current", "date");
    dayBtn.append(h("span", "cal-num", String(d.getDate())));
    if (list.length) dayBtn.append(buildDots(list));
    cell.append(dayBtn);

    if (list.length) {
      const chips = h("div", "cal-chips");
      for (const p of list.slice(0, MAX_CHIPS)) {
        const chip = makeButton(`chip chip--${p.status}`, p.text.trim() || "(no text)");
        chip.title = p.text;
        chip.dataset.postId = p.id;
        chip.dataset.focusKey = `chip-${p.id}`;
        chip.setAttribute("aria-label", `${STATUS_LABEL[p.status]} post: ${truncate(p.text, 80)}. Show in list.`);
        chips.append(chip);
      }
      if (list.length > MAX_CHIPS) {
        const extra = list.length - MAX_CHIPS;
        const more = makeButton("chip-more", `+${extra} more`);
        more.dataset.postId = list[MAX_CHIPS].id;
        more.dataset.focusKey = `more-${key}`;
        more.setAttribute("aria-label", `${plural(extra, "more post")} on ${fmtDay(key)}. Show in list.`);
        chips.append(more);
      }
      cell.append(chips);
    }
    frag.append(cell);
  }
  grid.replaceChildren(frag);

  if (focusKey) {
    const again = grid.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
  if (animate) restartAnimation(grid, "cal-grid--fade");
}

function onCalendarClick(e) {
  const jump = e.target.closest(".chip, .chip-more");
  if (jump) {
    jumpToPost(jump.dataset.postId);
    return;
  }
  const day = e.target.closest(".cal-day");
  if (day) pickDate(day.dataset.date);
}

function pickDate(key) {
  const d = parseYmd(key);
  if (!d) return;
  $("post-date").value = key;
  updateDateHint();
  hideAddError();
  if (d.getFullYear() !== state.view.year || d.getMonth() !== state.view.month) {
    state.view = { year: d.getFullYear(), month: d.getMonth() };
    renderCalendar(true);
  } else {
    renderCalendar(false);
  }
  $("post-text").focus();
}

function jumpToPost(id) {
  const p = state.posts.get(id);
  if (!p) return;
  let changed = false;
  if (state.filter !== "all") {
    state.filter = "all";
    syncFilterTabs();
    changed = true;
  }
  if (state.hidePast && p.postDate < todayKey()) {
    state.hidePast = false;
    $("hide-past").checked = false;
    renderCounts();
    changed = true;
  }
  if (changed) renderCards();

  const card = cardEls.get(id);
  if (!card || !card.isConnected) return;
  card.scrollIntoView({ behavior: scrollBehaviour(), block: "center" });
  card.focus({ preventScroll: true });
  card.classList.remove("card--flash");
  void card.offsetWidth;
  card.classList.add("card--flash");
  clearTimeout(card._flashTimer);
  card._flashTimer = setTimeout(() => card.classList.remove("card--flash"), FLASH_MS);
}

/* ------------------------------------------------------------------ */
/* Team (admins only)                                                  */
/* ------------------------------------------------------------------ */

function onMembersSnapshot(snap) {
  if (!state.session) return;
  state.members = snap.docs
    .map((d) => {
      const data = d.data({ serverTimestamps: "estimate" });
      return {
        id: d.id,
        email: typeof data.email === "string" ? data.email : d.id,
        addedBy: typeof data.addedBy === "string" ? data.addedBy : "",
        addedAt: toDate(data.addedAt),
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  state.membersError = null;
  renderMembers();
}

function onMembersError(err) {
  console.error("Members listener failed", err);
  state.membersError = err;
  renderMembers();
}

function openTeam() {
  if (!state.isAdmin) return;
  renderMembers();
  $("member-form-error").hidden = true;
  const dlg = $("team-dialog");
  if (typeof dlg.showModal === "function") {
    if (!dlg.open) dlg.showModal();
  } else {
    dlg.setAttribute("open", "");
  }
  // On phones, skip auto focus so the keyboard does not cover the list.
  if (!window.matchMedia("(pointer: coarse)").matches) $("member-email").focus();
}

function renderMembers() {
  const adminUl = $("admin-list");
  adminUl.replaceChildren(...adminList.map((email) => {
    const li = h("li", "member");
    const info = h("div", "member-info");
    info.append(h("span", "member-email", email));
    li.append(info, h("span", "tag", "Admin"));
    return li;
  }));

  const ul = $("member-list");
  const active = document.activeElement;
  const focusKey = active && ul.contains(active) ? active.dataset.focusKey : null;

  ul.replaceChildren(...state.members.map((m) => {
    const li = h("li", "member");
    const info = h("div", "member-info");
    info.append(h("span", "member-email", m.email));
    const metaParts = [];
    if (m.addedBy) metaParts.push(`Added by ${m.addedBy}`);
    if (m.addedAt) metaParts.push(`on ${fmtDate(m.addedAt)}`);
    if (metaParts.length) info.append(h("span", "member-meta", metaParts.join(" ")));
    const armed = memberArmed.has(m.id);
    const btn = makeButton(`btn btn--ghost btn--sm btn--remove${armed ? " btn--armed" : ""}`,
      armed ? "Click again to remove" : "Remove");
    btn.dataset.memberId = m.id;
    btn.dataset.focusKey = `rm-${m.id}`;
    btn.setAttribute("aria-label", armed ? `Click again to remove ${m.email}` : `Remove ${m.email}`);
    li.append(info, btn);
    return li;
  }));

  if (focusKey) {
    const again = ul.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
    if (again) again.focus({ preventScroll: true });
  }

  $("member-count").textContent = `(${state.members.length})`;
  $("member-empty").hidden = state.members.length > 0 || !!state.membersError;
  const errBox = $("member-error");
  if (state.membersError) {
    errBox.hidden = false;
    errBox.textContent = state.membersError.code === "permission-denied"
      ? "The team list could not be read: access was refused. Check that your email is in the admin list in firestore.rules and that the rules are published."
      : "The team list could not be loaded: " + (state.membersError.message || "unknown error");
  } else {
    errBox.hidden = true;
    errBox.textContent = "";
  }
}

function onAddMember(e) {
  e.preventDefault();
  if (!state.session || !state.isAdmin) return;
  const input = $("member-email");
  const errEl = $("member-form-error");
  const email = input.value.trim().toLowerCase();
  const fail = (msg) => {
    errEl.textContent = msg;
    errEl.hidden = false;
    input.focus();
  };
  if (!/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(email)) {
    fail("Enter a full email address, for example name@company.com.");
    return;
  }
  if (adminList.includes(email)) {
    fail("That email is already an admin, so it has access.");
    return;
  }
  if (state.members.some((m) => m.id === email)) {
    fail("That email is already on the team.");
    return;
  }
  errEl.hidden = true;
  input.value = "";
  safeWrite(() => fs.setDoc(fs.doc(db, "members", email), {
    email,
    addedBy: state.email,
    addedAt: fs.serverTimestamp(),
  })).then((ok) => {
    if (ok) toast(`${email} can now sign in.`, "success");
  });
}

function onMemberRemove(id) {
  if (!state.session || !state.isAdmin) return;
  if (memberArmed.has(id)) {
    clearTimeout(memberArmed.get(id));
    memberArmed.delete(id);
    renderMembers();
    safeWrite(() => fs.deleteDoc(fs.doc(db, "members", id))).then((ok) => {
      if (ok) toast(`Removed ${id} from the team.`, "success");
    });
    return;
  }
  memberArmed.set(id, setTimeout(() => {
    memberArmed.delete(id);
    renderMembers();
  }, CONFIRM_MS));
  renderMembers();
}

function disarmMembers() {
  for (const t of memberArmed.values()) clearTimeout(t);
  memberArmed.clear();
  if (state.session) renderMembers();
}

/* ------------------------------------------------------------------ */

init();
