// Cloud Functions Entry Point
import * as functions from 'firebase-functions';
import * as admin from 'firebase-admin';
import {
  createBracket,
  createEliminationFromPool,
  createLevelBracket,
  deleteBracket as deleteBracketFn,
} from './bracket';
import { generateSchedule as createSchedule } from './scheduling';
import { updateMatch as updateMatchFn } from './updateMatch';
import { submitBugReport as submitBugReportFn } from './bugReport';
import { submitReview as submitReviewFn } from './reviews';
import { searchSelfCheckInCandidates as searchSelfCheckInCandidatesFn, submitSelfCheckIn as submitSelfCheckInFn } from './selfCheckIn';
import {
  applyVolunteerCheckInAction as applyVolunteerCheckInActionFn,
  issueVolunteerSession as issueVolunteerSessionFn,
  revealVolunteerPin as revealVolunteerPinFn,
  setVolunteerPin as setVolunteerPinFn,
} from './volunteerAccess';
import { aggregatePlayerStats as aggregatePlayerStatsFn } from './playerStats';
import { executeMerge as executeMergeFn } from './playerMerge';
import { processScoreEvent as processScoreEventFn } from './processScoreEvent';

// Initialize Firebase Admin
admin.initializeApp();

const db = admin.firestore();

export const updateMatch = updateMatchFn;
export const submitBugReport = submitBugReportFn;
export const submitReview = submitReviewFn;
export const searchSelfCheckInCandidates = searchSelfCheckInCandidatesFn;
export const submitSelfCheckIn = submitSelfCheckInFn;
export const setVolunteerPin = setVolunteerPinFn;
export const revealVolunteerPin = revealVolunteerPinFn;
export const issueVolunteerSession = issueVolunteerSessionFn;
export const applyVolunteerCheckInAction = applyVolunteerCheckInActionFn;
export const aggregatePlayerStats = aggregatePlayerStatsFn;
export const executeMerge = executeMergeFn;
export const processScoreEvent = processScoreEventFn;

/**
 * Generate bracket for a tournament category (all formats including pool_to_elimination)
 */
export const generateBracket = functions.https.onCall(async (request) => {
  if (!request.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { tournamentId, categoryId, grandFinal, consolationFinal, seedOrdering, groupCount, qualifiersPerGroup, teamsPerPool, poolSeedingMethod } = request.data;

  if (!tournamentId || !categoryId) {
    throw new functions.https.HttpsError('invalid-argument', 'tournamentId and categoryId are required');
  }

  const userDoc = await db.collection('users').doc(request.auth.uid).get();
  const userRole = userDoc.data()?.role;
  if (!['admin', 'organizer'].includes(userRole)) {
    throw new functions.https.HttpsError('permission-denied', 'Only admins and organizers can generate brackets');
  }

  try {
    const result = await createBracket(tournamentId, categoryId, {
      grandFinal, consolationFinal, seedOrdering, groupCount, qualifiersPerGroup, teamsPerPool, poolSeedingMethod,
    });
    return result;
  } catch (error) {
    console.error('Error generating bracket:', error);
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to generate bracket');
  }
});

/**
 * Generate elimination stage from completed pool play
 */
export const generateEliminationFromPool = functions.https.onCall(async (request) => {
  if (!request.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { tournamentId, categoryId, consolationFinal, precomputedQualifierRegistrationIds, eliminationFormat, qualifiersPerGroup } = request.data;

  if (!tournamentId || !categoryId) {
    throw new functions.https.HttpsError('invalid-argument', 'tournamentId and categoryId are required');
  }

  const userDoc = await db.collection('users').doc(request.auth.uid).get();
  const userRole = userDoc.data()?.role;
  if (!['admin', 'organizer'].includes(userRole)) {
    throw new functions.https.HttpsError('permission-denied', 'Only admins and organizers can generate brackets');
  }

  try {
    const result = await createEliminationFromPool(tournamentId, categoryId, {
      consolationFinal, precomputedQualifierRegistrationIds, eliminationFormat, qualifiersPerGroup,
    });
    return result;
  } catch (error) {
    console.error('Error generating elimination from pool:', error);
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to generate elimination stage');
  }
});

/**
 * Generate a level-specific bracket under categories/{c}/levels/{l}/
 */
export const generateLevelBracket = functions.https.onCall(async (request) => {
  if (!request.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { tournamentId, categoryId, levelId, levelName, orderedRegistrationIds, eliminationFormat, grandFinal, consolationFinal } = request.data;

  if (!tournamentId || !categoryId || !levelId || !levelName || !orderedRegistrationIds) {
    throw new functions.https.HttpsError('invalid-argument', 'tournamentId, categoryId, levelId, levelName, and orderedRegistrationIds are required');
  }

  const userDoc = await db.collection('users').doc(request.auth.uid).get();
  const userRole = userDoc.data()?.role;
  if (!['admin', 'organizer'].includes(userRole)) {
    throw new functions.https.HttpsError('permission-denied', 'Only admins and organizers can generate brackets');
  }

  try {
    const result = await createLevelBracket(
      tournamentId, categoryId, levelId, levelName,
      orderedRegistrationIds, eliminationFormat || 'single_elimination',
      { grandFinal, consolationFinal }
    );
    return result;
  } catch (error) {
    console.error('Error generating level bracket:', error);
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to generate level bracket');
  }
});

/**
 * Delete all bracket data for a category (used before regeneration)
 */
export const deleteBracket = functions.https.onCall(async (request) => {
  if (!request.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User must be authenticated');
  }

  const { tournamentId, categoryId } = request.data;

  if (!tournamentId || !categoryId) {
    throw new functions.https.HttpsError('invalid-argument', 'tournamentId and categoryId are required');
  }

  const userDoc = await db.collection('users').doc(request.auth.uid).get();
  const userRole = userDoc.data()?.role;
  if (!['admin', 'organizer'].includes(userRole)) {
    throw new functions.https.HttpsError('permission-denied', 'Only admins and organizers can delete brackets');
  }

  try {
    await deleteBracketFn(tournamentId, categoryId);
    return { success: true };
  } catch (error) {
    console.error('Error deleting bracket:', error);
    throw new functions.https.HttpsError('internal', error instanceof Error ? error.message : 'Failed to delete bracket');
  }
});

/**
 * Generate schedule for a tournament
 */
export const generateSchedule = functions.https.onCall(
  async (request) => {
    // Verify authentication
    if (!request.auth) {
      throw new functions.https.HttpsError(
        'unauthenticated',
        'User must be authenticated'
      );
    }

    const { tournamentId } = request.data;

    if (!tournamentId) {
      throw new functions.https.HttpsError(
        'invalid-argument',
        'tournamentId is required'
      );
    }

    // Verify user is admin
    const userDoc = await db.collection('users').doc(request.auth.uid).get();
    const userRole = userDoc.data()?.role;

    if (userRole !== 'admin') {
      throw new functions.https.HttpsError(
        'permission-denied',
        'Only admins can generate schedules'
      );
    }

    try {
      await createSchedule(tournamentId);
      return { success: true };
    } catch (error) {
      console.error('Error generating schedule:', error);
      throw new functions.https.HttpsError(
        'internal',
        error instanceof Error ? error.message : 'Failed to generate schedule'
      );
    }
  }
);

/**
 * Firestore trigger: Auto-notify when match is ready
 *
 * NOTE: Commented out temporarily - uses v1 API syntax incompatible with firebase-functions v7
 * To re-enable, migrate to v2 API: import { onDocumentUpdated } from 'firebase-functions/v2/firestore'
 */
/*
export const onMatchUpdate = functions.firestore
  .document('tournaments/{tournamentId}/matches/{matchId}')
  .onUpdate(async (change, context) => {
    const before = change.before.data();
    const after = change.after.data();

    // Check if match became ready (both participants assigned)
    if (
      after.participant1Id &&
      after.participant2Id &&
      (!before.participant1Id || !before.participant2Id)
    ) {
      // Match is now ready to play
      await change.after.ref.update({
        status: 'ready',
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      // TODO: Create notifications for participants
    }
  });
*/

/**
 * HTTP trigger: Health check
 */
export const healthCheck = functions.https.onRequest((_req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    version: '1.0.0',
  });
});
