import { describe, expect, it } from 'vitest';
import { BRANDING_MAX_FILE_SIZE_BYTES, validateBrandingFile } from '@/services/uploads';

describe('branding upload validation', () => {
  it('accepts small PNG, JPEG and WebP images', () => {
    for (const type of ['image/png', 'image/jpeg', 'image/webp']) {
      expect(validateBrandingFile(new File(['x'], 'logo', { type }))).toBeNull();
    }
  });

  it('rejects non-images and image types the upload API does not take', () => {
    expect(validateBrandingFile(new File(['x'], 'notes.txt', { type: 'text/plain' }))).toMatch(/image files/i);
    expect(validateBrandingFile(new File(['x'], 'logo.gif', { type: 'image/gif' }))).toMatch(/PNG, JPEG or WebP/);
  });

  it('rejects oversize files', () => {
    const file = new File(['x'], 'logo.png', { type: 'image/png' });
    Object.defineProperty(file, 'size', { value: BRANDING_MAX_FILE_SIZE_BYTES + 1 });

    expect(validateBrandingFile(file)).toMatch(/2 MB/i);
  });
});
