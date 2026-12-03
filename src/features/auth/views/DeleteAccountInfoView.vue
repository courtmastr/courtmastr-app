<script setup lang="ts">
// /delete-account: the public account deletion page the app stores link to (Google Play "delete account URL",
// Apple's account deletion guideline). It says how to delete, what goes and what stays.
import { computed } from 'vue';
import { usePublicPageMetadata } from '@/composables/usePublicPageMetadata';
import PublicMarketingPageShell from '@/features/public/components/PublicMarketingPageShell.vue';
import { useAuthStore } from '@/stores/auth';

usePublicPageMetadata({
  title: 'Delete your account',
  description: 'How to delete your CourtMastr account, and what is deleted and kept.',
  canonicalPath: '/delete-account',
});

const authStore = useAuthStore();
const signedIn = computed(() => authStore.isAuthenticated);
const contactEmail = 'legal@courtmastr.com';
</script>

<template>
  <PublicMarketingPageShell
    eyebrow="Account"
    title="Delete your CourtMastr account"
    subtitle="You can delete your account yourself, in the app or on the web."
    :max-width="760"
  >
    <v-card class="pa-6 pa-md-8">
      <section class="mb-5">
        <h2 class="text-h6 mb-2">
          In the CourtMastr app
        </h2>
        <p class="text-body-2 mb-0">
          Open the <strong>Me</strong> tab, tap <strong>Delete account</strong>, type DELETE and confirm.
        </p>
      </section>

      <section class="mb-5">
        <h2 class="text-h6 mb-2">
          On the web
        </h2>
        <p class="text-body-2 mb-3">
          Sign in, open <strong>Profile</strong>, choose <strong>Delete my account</strong>, type DELETE and confirm.
        </p>
        <v-btn
          color="primary"
          variant="flat"
          min-height="44"
          :to="signedIn ? '/profile' : { path: '/login', query: { redirect: '/profile' } }"
          data-testid="delete-account-go"
        >
          {{ signedIn ? 'Go to Profile' : 'Sign in to delete' }}
        </v-btn>
      </section>

      <section class="mb-5">
        <h2 class="text-h6 mb-2">
          What is deleted
        </h2>
        <p class="text-body-2 mb-0">
          Your sign-in, profile, email and phone, registered devices, alerts and alert settings, and your staff roles
          in tournaments and clubs. This happens right away and cannot be undone.
        </p>
      </section>

      <section class="mb-5">
        <h2 class="text-h6 mb-2">
          What is kept
        </h2>
        <p class="text-body-2 mb-0">
          Tournament records belong to the organizers who ran them. Entries, brackets, scores and results stay, with
          your name as the organizer entered it, but they are no longer linked to an account. If you are the last
          owner of a tournament or the last admin of a club, add another one first.
        </p>
      </section>

      <section>
        <h2 class="text-h6 mb-2">
          Can't sign in?
        </h2>
        <p class="text-body-2 mb-0">
          Email <a :href="`mailto:${contactEmail}`">{{ contactEmail }}</a> from the address on your account and we
          will delete it for you.
        </p>
      </section>
    </v-card>
  </PublicMarketingPageShell>
</template>
