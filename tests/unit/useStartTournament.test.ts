import { describe, expect, it, vi } from 'vitest';

const push = vi.fn();
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }));

import { useStartTournament } from '@/composables/useStartTournament';

describe('useStartTournament (QA-02)', () => {
  it('opens Match Control, where the lifecycle steps are confirmed one at a time', async () => {
    const { startTournament } = useStartTournament();
    await startTournament('t1');
    expect(push).toHaveBeenCalledWith({ path: '/tournaments/t1/match-control' });
  });

  it('does nothing without a tournament', async () => {
    push.mockClear();
    await useStartTournament().startTournament('');
    expect(push).not.toHaveBeenCalled();
  });
});
