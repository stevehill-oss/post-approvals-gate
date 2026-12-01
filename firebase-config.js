// Firebase settings for Post Approvals Gate.
//
// Replace every PASTE value with the settings of your Firebase web app.
// Find them in the Firebase console: Project settings > General > Your apps > SDK setup and
// configuration > Config. These values are safe to publish: access to the data is controlled by
// Google sign-in and by the rules in firestore.rules.
//
// Until every PASTE value is replaced, the app shows a setup message instead of loading.

export const firebaseConfig = { apiKey: "PASTE", authDomain: "PASTE", projectId: "PASTE", storageBucket: "PASTE", messagingSenderId: "PASTE", appId: "PASTE" };

// Admins can add and remove team members. Use lowercase email addresses, for example
// ["name@company.com"]. Keep this list the same as the admin list in firestore.rules.
export const ADMIN_EMAILS = ["PASTE_ADMIN_EMAIL"];
