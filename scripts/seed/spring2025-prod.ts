/**
 * Spring Classic 2025 Tournament Seed - Production
 *
 * Seeds a second tournament to production.
 * Run: npm run seed:spring2025:prod
 */

import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import {
  getFirestore,
  addDoc,
  collection,
  serverTimestamp,
  Timestamp,
} from 'firebase/firestore';
import { createOrSignIn } from './helpers';

const getRequiredEnv = (name: string): string => {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
};

const app = initializeApp({
  apiKey: 'AIzaSyAiCLrYmiFZyM_fNVxVvf34AaVHn_bPWOY',
  authDomain: 'courtmaster-v2.firebaseapp.com',
  projectId: 'courtmaster-v2',
  storageBucket: 'courtmaster-v2.firebasestorage.app',
  messagingSenderId: '137312981992',
  appId: '1:137312981992:web:a27ff1730942f3d2850a5d',
});

const auth = getAuth(app);
const db = getFirestore(app);

async function main(): Promise<void> {
  console.log('\n' + '='.repeat(64));
  console.log('  Seed: Spring Classic 2025 (Production)');
  console.log('='.repeat(64));
  console.log('\n  WARNING: Writing to the REAL production database.');
  console.log('  Press Ctrl+C within 5 seconds to abort...\n');
  await new Promise((resolve) => setTimeout(resolve, 5000));

  try {
    console.log('\n[1] Setting up admin user...');
    const adminId = await createOrSignIn(auth, db, {
      email: 'admin@courtmastr.com',
      password: getRequiredEnv('COURTMASTR_SEED_OPERATOR_PASSWORD'),
      displayName: 'Tournament Admin',
      role: 'admin',
    });

    // Re-authenticate as admin
    await signInWithEmailAndPassword(auth, 'admin@courtmastr.com', getRequiredEnv('COURTMASTR_SEED_OPERATOR_PASSWORD'));

    console.log('\n[2] Creating Spring Classic 2025 Tournament...');
    const startDate = new Date();
    startDate.setDate(startDate.getDate() + 30);
    startDate.setHours(8, 0, 0, 0);

    const tRef = await addDoc(collection(db, 'tournaments'), {
      name: 'Spring Classic 2025',
      description: 'Annual Spring Badminton Championship',
      sport: 'badminton',
      format: 'single_elimination',
      status: 'draft',
      state: 'SETUP',
      location: 'Springfield Community Center',
      startDate: Timestamp.fromDate(startDate),
      endDate: Timestamp.fromDate(new Date(startDate.getTime() + 2 * 24 * 60 * 60 * 1000)),
      registrationDeadline: Timestamp.fromDate(new Date(startDate.getTime() - 7 * 24 * 60 * 60 * 1000)),
      maxParticipants: 100,
      settings: {
        minRestTimeMinutes: 10,
        matchDurationMinutes: 25,
        allowSelfRegistration: true,
        requireApproval: true,
        gamesPerMatch: 3,
        pointsToWin: 21,
        mustWinBy: 2,
        maxPoints: 30,
      },
      createdBy: adminId,
      organizerIds: [adminId],
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const tournamentId = tRef.id;
    console.log(`  Created tournament: ${tournamentId}`);

    console.log('\n[3] Creating Categories...');
    const categories = [
      { name: "Men's Singles", type: 'singles', gender: 'men' },
      { name: "Women's Singles", type: 'singles', gender: 'women' },
      { name: "Men's Doubles", type: 'doubles', gender: 'men' },
      { name: "Women's Doubles", type: 'doubles', gender: 'women' },
      { name: 'Mixed Doubles', type: 'mixed_doubles', gender: 'mixed' },
    ];

    for (const cat of categories) {
      const cRef = await addDoc(collection(db, 'tournaments', tournamentId, 'categories'), {
        tournamentId,
        name: cat.name,
        type: cat.type,
        gender: cat.gender,
        ageGroup: 'open',
        format: 'single_elimination',
        status: 'setup',
        seedingEnabled: true,
        maxParticipants: 32,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      console.log(`  Created category: ${cat.name} (${cRef.id})`);
    }

    console.log('\n[4] Creating Courts...');
    for (let i = 1; i <= 4; i++) {
      await addDoc(collection(db, 'tournaments', tournamentId, 'courts'), {
        tournamentId,
        name: `Court ${i}`,
        number: i,
        status: 'available',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    console.log('  Created 4 courts');

    console.log('\n' + '='.repeat(64));
    console.log('  Spring Classic 2025 Seed completed successfully!');
    console.log('='.repeat(64));
    console.log(`\n  Tournament ID: ${tournamentId}`);
    console.log("  Categories: Men's Singles, Women's Singles, Men's Doubles, Women's Doubles, Mixed Doubles");
    console.log('  Status: Draft (ready for registration)');
    console.log('  Login: admin@courtmastr.com / <COURTMASTR_SEED_OPERATOR_PASSWORD>');
    console.log('');

    process.exit(0);
  } catch (error) {
    console.error('\nSeed failed:', error);
    process.exit(1);
  }
}

main();
