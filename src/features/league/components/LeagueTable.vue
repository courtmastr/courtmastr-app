<script setup lang="ts">
// A league standings table (session or season): rank, games played and won, points for, against and difference.
import type { Schema } from '@/services/api';

defineProps<{ rows: readonly Schema<'LeagueStandingsRow'>[] }>();

const signed = (n: number): string => (n > 0 ? `+${n}` : String(n));
</script>

<template>
  <v-table
    v-if="rows.length > 0"
    density="compact"
  >
    <thead>
      <tr>
        <th class="text-left">
          #
        </th>
        <th class="text-left">
          Player
        </th>
        <th class="text-right">
          Played
        </th>
        <th class="text-right">
          Won
        </th>
        <th class="text-right">
          For
        </th>
        <th class="text-right">
          Against
        </th>
        <th class="text-right">
          +/-
        </th>
      </tr>
    </thead>
    <tbody>
      <tr
        v-for="r in rows"
        :key="r.personId"
      >
        <td>{{ r.rank }}</td>
        <td>{{ r.name }}</td>
        <td class="text-right">
          {{ r.played }}
        </td>
        <td class="text-right">
          {{ r.won }}
        </td>
        <td class="text-right">
          {{ r.pointsFor }}
        </td>
        <td class="text-right">
          {{ r.pointsAgainst }}
        </td>
        <td class="text-right">
          {{ signed(r.pointsDifference) }}
        </td>
      </tr>
    </tbody>
  </v-table>
  <div
    v-else
    class="text-medium-emphasis text-body-2"
  >
    No results yet.
  </div>
</template>
