import { describe, expect, it } from 'vitest';
import { installComboboxWrapperFix, stripComboboxWrapper, stripComboboxWrappers } from '@/plugins/comboboxWrappers';

const select = (): string =>
  '<div class="v-field" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="m1">' +
  '<label id="f1-label">Category</label><input role="combobox" aria-labelledby="f1-label" aria-expanded="false"></div>';

const wrapper = (): Element => document.querySelector('.v-field')!;
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('combobox wrapper fix (#303)', () => {
  it('leaves the named input as the only combobox', () => {
    document.body.innerHTML = select();
    stripComboboxWrappers(document.body);
    expect(wrapper().hasAttribute('role')).toBe(false);
    expect(wrapper().hasAttribute('aria-haspopup')).toBe(false);
    expect(wrapper().hasAttribute('aria-expanded')).toBe(false);
    expect(wrapper().hasAttribute('aria-controls')).toBe(false);
    const input = document.querySelector('input')!;
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelectorAll('[role="combobox"]')).toHaveLength(1);
  });

  it('does not touch a text field or a wrapper without a combobox input', () => {
    document.body.innerHTML = '<div class="v-field" role="textbox"><input type="text"></div>';
    expect(stripComboboxWrapper(wrapper())).toBe(false);
    expect(wrapper().getAttribute('role')).toBe('textbox');
  });

  it('cleans selects that mount later and an aria-expanded the menu sets again', async () => {
    document.body.innerHTML = '';
    const stop = installComboboxWrapperFix(document.body);
    const host = document.createElement('div');
    host.innerHTML = select();
    document.body.appendChild(host);
    await tick();
    expect(wrapper().hasAttribute('role')).toBe(false);

    wrapper().setAttribute('aria-expanded', 'true');
    await tick();
    expect(wrapper().hasAttribute('aria-expanded')).toBe(false);
    stop();
  });
});
