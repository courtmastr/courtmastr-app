// Super Admin Store — platform-level org browsing, suspension and the "view as org" context.
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useOrganizationsStore } from '@/stores/organizations'
import { useTournamentStore } from '@/stores/tournaments'
import { api, call, collectPages } from '@/services/api'
import { mapOrganization } from '@/services/apiMappers'
import type { Organization } from '@/types'

interface PlatformStats {
  totalOrgs: number
  activeTournaments: number
  totalUsers: number
  newTournamentsLast30Days: number
}

export const useSuperAdminStore = defineStore('superAdmin', () => {
  const router = useRouter()
  const allOrgs = ref<Organization[]>([])
  const viewingOrgId = ref<string | null>(null)
  const viewingOrg = ref<Organization | null>(null)
  const platformStats = ref<PlatformStats | null>(null)
  const loading = ref(false)

  const isImpersonating = computed(() => viewingOrgId.value !== null)

  const replaceOrg = (org: Organization): void => {
    if (viewingOrg.value?.id === org.id) viewingOrg.value = org
    const idx = allOrgs.value.findIndex((o) => o.id === org.id)
    if (idx !== -1) allOrgs.value[idx] = org
  }

  async function fetchAllOrgs(): Promise<void> {
    loading.value = true
    try {
      const items = await collectPages((cursor) =>
        call(api.GET('/orgs', { params: { query: { cursor, limit: 100 } } }), { toast: 'Failed to load organizations' }),
      )
      allOrgs.value = items.map(mapOrganization)
    } finally {
      loading.value = false
    }
  }

  async function fetchPlatformStats(): Promise<void> {
    const overview = await call(api.GET('/admin/overview'), { toast: 'Failed to load platform stats' })
    platformStats.value = {
      totalOrgs: overview.orgs ?? 0,
      activeTournaments: overview.activeTournaments ?? 0,
      totalUsers: overview.users ?? 0,
      newTournamentsLast30Days: overview.tournamentsCreatedLast30d ?? 0,
    }
  }

  async function enterOrg(orgId: string): Promise<void> {
    const orgsStore = useOrganizationsStore()
    const tournamentsStore = useTournamentStore()
    const org = await orgsStore.fetchOrgById(orgId)
    if (!org) return
    viewingOrgId.value = orgId
    viewingOrg.value = org
    orgsStore.currentOrg = org
    orgsStore.currentOrgMembers = await orgsStore.fetchOrgMembers(orgId)
    tournamentsStore.unsubscribeTournaments()
    router.push('/tournaments')
  }

  function exitOrg(): void {
    const orgsStore = useOrganizationsStore()
    const authStore = useAuthStore()
    const tournamentsStore = useTournamentStore()
    viewingOrgId.value = null
    viewingOrg.value = null
    const activeId = authStore.currentUser?.activeOrgId
    orgsStore.currentOrg = activeId
      ? orgsStore.myOrgs.find((o) => o.id === activeId) ?? null
      : null
    orgsStore.currentOrgMembers = []
    tournamentsStore.unsubscribeTournaments()
    router.push('/super/orgs')
  }

  async function suspendOrg(orgId: string, reason = 'Suspended by platform admin'): Promise<void> {
    const org = await call(
      api.PUT('/orgs/{orgId}/suspension', { params: { path: { orgId } }, body: { reason } }),
      { toast: 'Failed to suspend organization' },
    )
    replaceOrg(mapOrganization(org))
  }

  async function unsuspendOrg(orgId: string): Promise<void> {
    const org = await call(
      api.DELETE('/orgs/{orgId}/suspension', { params: { path: { orgId } } }),
      { toast: 'Failed to unsuspend organization' },
    )
    replaceOrg(mapOrganization(org))
  }

  async function setOrgEntitlements(orgId: string, body: { liveScores?: boolean; partnerApi?: boolean }, toast: string): Promise<void> {
    const entitlements = await call(api.PUT('/orgs/{orgId}/entitlements', { params: { path: { orgId } }, body }), { toast })
    const org = allOrgs.value.find((o) => o.id === orgId)
    if (org) replaceOrg({ ...org, entitlements })
  }

  /** Turns live push to phone and web viewers on or off for every tournament of the org that does not override it. */
  async function setOrgLiveScores(orgId: string, liveScores: boolean): Promise<void> {
    await setOrgEntitlements(orgId, { liveScores }, 'Failed to change live scores')
  }

  /** Turns partner API keys on or off for the org. Off keeps its keys but the API refuses them. */
  async function setOrgPartnerApi(orgId: string, partnerApi: boolean): Promise<void> {
    await setOrgEntitlements(orgId, { partnerApi }, 'Failed to change the partner API')
  }

  return {
    allOrgs,
    viewingOrgId,
    viewingOrg,
    platformStats,
    loading,
    isImpersonating,
    fetchAllOrgs,
    fetchPlatformStats,
    enterOrg,
    exitOrg,
    suspendOrg,
    unsuspendOrg,
    setOrgLiveScores,
    setOrgPartnerApi,
  }
})
