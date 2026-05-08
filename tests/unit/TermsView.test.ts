import { beforeEach, describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import TermsView from '@/features/public/views/TermsView.vue';

const mockDeps = vi.hoisted(() => ({
  setMetadata: vi.fn(),
}));

vi.mock('@/composables/usePublicPageMetadata', () => ({
  usePublicPageMetadata: mockDeps.setMetadata,
}));

const mountView = () => shallowMount(TermsView, {
  global: {
    renderStubDefaultSlot: true,
    stubs: {
      PublicMarketingPageShell: {
        props: {
          eyebrow: { type: String, required: true },
          title: { type: String, required: true },
          subtitle: { type: String, required: true },
          maxWidth: { type: Number, required: true },
        },
        template: '<main><p>{{ subtitle }}</p><slot /></main>',
      },
      'v-card': {
        template: '<article><slot /></article>',
      },
    },
  },
});

describe('TermsView', () => {
  beforeEach(() => {
    mockDeps.setMetadata.mockReset();
  });

  it('publishes stronger CourtMastr intellectual-property restrictions', () => {
    const wrapper = mountView();
    const text = wrapper.text();

    expect(mockDeps.setMetadata).toHaveBeenCalledWith({
      title: 'Terms of Service',
      description: 'Terms of service for CourtMastr by Marvy Technologies.',
      canonicalPath: '/terms',
    });
    expect(text).toContain('Last updated: May 8, 2026');
    expect(text).toContain('CourtMastr software, source code, user interface');
    expect(text).toContain('Restrictions on Copying and Reverse Engineering');
    expect(text).toContain('you may not copy, reproduce, distribute');
    expect(text).toContain('reverse engineer, decompile, disassemble');
    expect(text).toContain('Copyright Complaints');
    expect(text).toContain('legal@courtmastr.com');
  });
});
