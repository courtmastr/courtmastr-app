#!/usr/bin/env node
// Verifies the Firestore security hotfix (SEC-01, SEC-02) against the local emulators.
// Usage: npx firebase emulators:exec --only auth,firestore --project demo-courtmaster \
//          "node scripts/testing/verify-security-rules.mjs"
import { initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signOut } from 'firebase/auth';
import {
  addDoc,
  collection,
  connectFirestoreEmulator,
  doc,
  getFirestore,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';

const PROJECT_ID = 'demo-courtmaster';
const FIRESTORE_URL = `http://127.0.0.1:8080/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

const app = initializeApp({ projectId: PROJECT_ID, apiKey: 'demo-key', authDomain: 'localhost' });
const auth = getAuth(app);
const db = getFirestore(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
connectFirestoreEmulator(db, '127.0.0.1', 8080);

const results = [];
const expectOutcome = async (name, shouldSucceed, fn) => {
  try {
    await fn();
    results.push({ name, ok: shouldSucceed, detail: shouldSucceed ? 'allowed' : 'ALLOWED (expected deny)' });
  } catch (err) {
    const denied = String(err?.code ?? err).includes('permission-denied');
    if (!denied) {
      results.push({ name, ok: false, detail: `unexpected error: ${err?.message ?? err}` });
      return;
    }
    results.push({ name, ok: !shouldSucceed, detail: shouldSucceed ? 'DENIED (expected allow)' : 'denied' });
  }
};

// Seed docs with admin privileges via the emulator's owner bypass token.
const seedDoc = async (path, fields) => {
  const toValue = (v) => {
    if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
    if (typeof v === 'boolean') return { booleanValue: v };
    return { stringValue: String(v) };
  };
  const body = { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, toValue(v)])) };
  const res = await fetch(`${FIRESTORE_URL}/${path}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer owner', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Seed failed for ${path}: ${res.status} ${await res.text()}`);
};

const newUser = async (label) => {
  const email = `${label}-${process.pid}-${results.length}@rules.test`;
  const { user } = await createUserWithEmailAndPassword(auth, email, 'password123');
  return user;
};

const run = async () => {
  // SEC-01: self-registration cannot pick an elevated role.
  const attacker = await newUser('attacker');
  await expectOutcome('user cannot self-create profile with role=admin', false, () =>
    setDoc(doc(db, 'users', attacker.uid), { email: attacker.email, role: 'admin', createdAt: serverTimestamp() }));
  await expectOutcome('user cannot self-create profile with role=organizer', false, () =>
    setDoc(doc(db, 'users', attacker.uid), { email: attacker.email, role: 'organizer', createdAt: serverTimestamp() }));
  await expectOutcome('user cannot create another user\'s profile', false, () =>
    setDoc(doc(db, 'users', 'someone-else'), { email: 'x@y.z', role: 'player', createdAt: serverTimestamp() }));
  await expectOutcome('user can self-create profile with role=player', true, () =>
    setDoc(doc(db, 'users', attacker.uid), { email: attacker.email, role: 'player', createdAt: serverTimestamp() }));
  await expectOutcome('user cannot escalate role after create', false, () =>
    updateDoc(doc(db, 'users', attacker.uid), { role: 'admin' }));
  await signOut(auth);

  // SEC-02: a global organizer cannot modify a tournament they do not organize.
  const rogue = await newUser('rogue-organizer');
  await seedDoc(`users/${rogue.uid}`, { email: rogue.email, role: 'organizer' });
  await seedDoc('tournaments/rules-victim', { name: 'Victim Open', organizerIds: ['owner-uid'] });
  await expectOutcome('organizer cannot update a tournament they do not organize', false, () =>
    updateDoc(doc(db, 'tournaments', 'rules-victim'), { organizerIds: [rogue.uid] }));
  await expectOutcome('organizer cannot create a tournament without listing themselves', false, () =>
    addDoc(collection(db, 'tournaments'), { name: 'Orphan', organizerIds: ['owner-uid'] }));
  await expectOutcome('organizer can create a tournament they organize', true, () =>
    addDoc(collection(db, 'tournaments'), { name: 'Mine', organizerIds: [rogue.uid] }));
  await seedDoc('tournaments/rules-own', { name: 'Own Open', organizerIds: [rogue.uid] });
  await expectOutcome('organizer can update a tournament they organize', true, () =>
    updateDoc(doc(db, 'tournaments', 'rules-own'), { name: 'Own Open 2' }));
  await signOut(auth);

  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed += 1;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.detail})`);
  }
  console.log(`\n${results.length - failed}/${results.length} rule checks passed`);
  process.exit(failed ? 1 : 0);
};

run().catch((err) => {
  console.error('Rule verification crashed:', err);
  process.exit(1);
});
