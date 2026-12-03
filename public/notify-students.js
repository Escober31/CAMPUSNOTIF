// Put this file next to firebase-config.js on BOTH the admin site and the staff site.
// After a post is saved to Firebase, call notifyStudentsByEmail(collectionName, newDocId).
// It never blocks or breaks posting: if the email step fails, the post is still saved.
import { auth } from './firebase-config.js';

const NOTIFY_URL = 'https://studentcampnotif.vercel.app/api/notify';

export async function notifyStudentsByEmail(collectionName, docId) {
  try {
    const user = auth.currentUser;
    if (!user || !docId) return null;
    const token = await user.getIdToken();
    const res = await fetch(NOTIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ collection: collectionName, id: docId })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) console.warn('Email notify failed:', data.error || res.status);
    return data;
  } catch (err) {
    console.warn('Email notify error:', err);
    return null;
  }
}