import { createRouter, createWebHistory } from '@ionic/vue-router';
import type { RouteLocationNormalized, RouteRecordRaw } from 'vue-router';
import { useSessionStore } from './stores/session';
import TabsShell from './views/TabsShell.vue';

const routes: RouteRecordRaw[] = [
  { path: '/', redirect: () => homeFor() },
  { path: '/welcome', component: () => import('./views/WelcomeView.vue'), meta: { public: true } },
  { path: '/sign-in', component: () => import('./views/SignInView.vue'), meta: { public: true } },
  { path: '/scorer/pin', component: () => import('./views/scorer/PinEntryView.vue'), meta: { public: true } },
  { path: '/link/:code', component: () => import('./views/LinkView.vue'), meta: { public: true } },
  // A signed-in player enters the player code from the desk (PD-2).
  { path: '/link', component: () => import('./views/LinkView.vue'), meta: { player: true } },
  // The score pad has no chrome: outside the tab shell.
  { path: '/score/:tournamentId/:matchId', component: () => import('./views/scorer/ScorePadView.vue') },
  {
    path: '/tabs/',
    component: TabsShell,
    children: [
      { path: '', redirect: () => homeFor() },
      { path: 'today', component: () => import('./views/player/TodayView.vue'), meta: { player: true } },
      { path: 'matches', component: () => import('./views/player/MatchesView.vue'), meta: { player: true } },
      { path: 'matches/:tournamentId/:matchId', component: () => import('./views/player/MatchDetailView.vue'), meta: { player: true } },
      { path: 'check-in/:tournamentId/:matchId', component: () => import('./views/player/CheckInView.vue'), meta: { player: true } },
      { path: 'score', component: () => import('./views/scorer/ScorerHomeView.vue') },
      { path: 'score/:tournamentId', component: () => import('./views/scorer/CourtsView.vue') },
      { path: 'me', component: () => import('./views/MeView.vue') },
    ],
  },
];

/** Where a person lands: Today for players, Score for PIN-only scorers, Welcome for guests. */
export const homeFor = (): string => {
  const session = useSessionStore();
  if (session.isPlayer) return '/tabs/today';
  if (session.isScorer) return '/tabs/score';
  return '/welcome';
};

export const router = createRouter({ history: createWebHistory(import.meta.env.BASE_URL), routes });

router.beforeEach((to: RouteLocationNormalized) => {
  const session = useSessionStore();
  if (to.meta.public) return true;
  if (to.meta.player && !session.isPlayer) return session.isScorer ? '/tabs/score' : '/sign-in';
  if (session.isGuest) return '/welcome';
  return true;
});
