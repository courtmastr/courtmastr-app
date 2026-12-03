<script setup lang="ts">
// Mobile app QR codes for the organizer: the venue check-in poster (players check themselves in from the app)
// and one sticker per court (scanning opens Scorer mode on that court). Codes are signed and expire; nothing is
// stored, so printing a fresh sheet is the way to renew them.
import { computed, ref } from 'vue';
import QRCode from 'qrcode';
import BaseDialog from '@/components/common/BaseDialog.vue';
import {
  COURT_MAX_HOURS,
  VENUE_MAX_HOURS,
  createCourtScorerLink,
  createVenueCheckInCode,
  qrSheetHtml,
  type QrSheetItem,
} from '@/services/appLinks';
import type { Court } from '@/types';

const props = defineProps<{
  modelValue: boolean;
  tournamentId: string;
  tournamentName: string;
  courts: readonly Court[];
}>();

const emit = defineEmits<{
  'update:modelValue': [value: boolean];
}>();

type Kind = 'venue' | 'courts';

const kind = ref<Kind>('venue');
const venueHours = ref(12);
const courtHours = ref(72);
const busy = ref(false);
const error = ref('');

const VENUE_CHOICES = [
  { title: '12 hours (one day)', value: 12 },
  { title: '24 hours', value: 24 },
  { title: '3 days', value: VENUE_MAX_HOURS },
];
const COURT_CHOICES = [
  { title: '24 hours', value: 24 },
  { title: '3 days', value: 72 },
  { title: '1 week', value: COURT_MAX_HOURS },
];

const sortedCourts = computed(() => [...props.courts].sort((a, b) => (a.number ?? 0) - (b.number ?? 0)));

const formatExpiry = (iso: string): string =>
  new Date(iso).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const toItem = async (title: string, url: string, expiresAt: string): Promise<QrSheetItem> => ({
  title,
  subtitle: `${props.tournamentName} · works until ${formatExpiry(expiresAt)}`,
  qrDataUrl: await QRCode.toDataURL(url, { width: 600, margin: 2, errorCorrectionLevel: 'M' }),
});

const buildItems = async (): Promise<QrSheetItem[]> => {
  if (kind.value === 'venue') {
    const link = await createVenueCheckInCode(props.tournamentId, venueHours.value);
    return [await toItem('Check in here', link.url, link.expiresAt)];
  }
  const items: QrSheetItem[] = [];
  for (const court of sortedCourts.value) {
    const link = await createCourtScorerLink(props.tournamentId, court.id, courtHours.value);
    items.push(await toItem(`Score ${court.name}`, link.url, link.expiresAt));
  }
  return items;
};

/** Opens the sheet in a new tab and prints it. The tab is opened first so pop-up blockers allow it. */
const printSheet = async (): Promise<void> => {
  error.value = '';
  const sheet = window.open('', '_blank');
  if (!sheet) {
    error.value = 'Allow pop-ups for this site to print the QR codes.';
    return;
  }
  busy.value = true;
  try {
    const items = await buildItems();
    const heading = kind.value === 'venue' ? 'Venue check-in QR' : 'Court scorer QR stickers';
    sheet.document.open();
    sheet.document.write(qrSheetHtml(heading, items));
    sheet.document.close();
    sheet.focus();
    sheet.print();
  } catch (err) {
    console.error('Error creating app QR codes:', err);
    sheet.close();
    error.value = 'Could not create the QR codes. Try again.';
  } finally {
    busy.value = false;
  }
};
</script>

<template>
  <BaseDialog
    :model-value="modelValue"
    title="Mobile app QR codes"
    max-width="480"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <template #actions>
      <v-spacer />
      <v-btn
        variant="text"
        @click="emit('update:modelValue', false)"
      >
        Close
      </v-btn>
      <v-btn
        color="primary"
        variant="flat"
        :loading="busy"
        :disabled="kind === 'courts' && !sortedCourts.length"
        data-testid="app-qr-print"
        @click="printSheet"
      >
        Print
      </v-btn>
    </template>

    <v-btn-toggle
      v-model="kind"
      mandatory
      divided
      variant="outlined"
      class="mb-4"
    >
      <v-btn value="venue">
        Venue check-in
      </v-btn>
      <v-btn value="courts">
        Court stickers
      </v-btn>
    </v-btn-toggle>

    <template v-if="kind === 'venue'">
      <p class="text-body-2 mb-3">
        A poster for the desk. Players scan it in the CourtMastr app to check themselves in.
        It cannot be cancelled early, so keep it short and print a fresh one each day.
      </p>
      <v-select
        v-model="venueHours"
        :items="VENUE_CHOICES"
        label="Works for"
        density="compact"
        variant="outlined"
        hide-details
      />
    </template>
    <template v-else>
      <p class="text-body-2 mb-3">
        One sticker per court ({{ sortedCourts.length }}). Scanning opens Scorer mode on that court.
        The scorer still needs the PIN or a scorekeeper sign-in.
      </p>
      <v-select
        v-model="courtHours"
        :items="COURT_CHOICES"
        label="Works for"
        density="compact"
        variant="outlined"
        hide-details
      />
    </template>

    <v-alert
      v-if="error"
      type="error"
      variant="tonal"
      density="compact"
      class="mt-3"
    >
      {{ error }}
    </v-alert>
  </BaseDialog>
</template>
