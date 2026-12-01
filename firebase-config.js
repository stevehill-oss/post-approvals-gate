// Firebase settings for Post Approvals Gate.
//
// These values are safe to publish: they only identify the project. Access to the data is
// controlled by Google sign-in and by the security rules in firestore.rules.

export const firebaseConfig = {
  apiKey: "AIzaSyCfUdqt1MWpW34f4qeZR4jdyfHmGSHv2Dk",
  authDomain: "post-approvals-gate.firebaseapp.com",
  projectId: "post-approvals-gate",
  storageBucket: "post-approvals-gate.firebasestorage.app",
  messagingSenderId: "867233462748",
  appId: "1:867233462748:web:c022d3a94b2a0f9c0ab719",
};

// Admins are no longer listed here. A person is an admin when their document in the
// members collection has role "admin" (set in the Firebase console). Leave this empty.
export const ADMIN_EMAILS = [];
