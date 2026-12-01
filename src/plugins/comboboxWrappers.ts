// One combobox per Vuetify select (issue 303).
//
// Vuetify 3.11 puts `role="combobox"` (with aria-haspopup, aria-expanded and aria-controls from the menu activator)
// on the `.v-field` wrapper of every v-select and v-autocomplete, and again on the input inside it. Only the input is
// focusable and only the input gets a name (its label or the component's aria-label), so screen readers and axe meet
// a second, unnamed combobox around each select. This drops the combobox semantics from the wrapper, once for the
// whole app, and leaves the named input as the one combobox. Naming the wrapper instead would announce every select
// twice under the same name.

const WRAPPER_ATTRS = ['role', 'aria-haspopup', 'aria-expanded', 'aria-controls'] as const;

const isDuplicateWrapper = (el: Element): boolean =>
  el.classList.contains('v-field') && el.getAttribute('role') !== null && el.querySelector('input[role="combobox"]') !== null;

/** Strips the combobox attributes from one select wrapper. Returns true when it changed anything. */
export const stripComboboxWrapper = (wrapper: Element): boolean => {
  if (!wrapper.classList.contains('v-field') || !wrapper.querySelector('input[role="combobox"]')) return false;
  let changed = false;
  for (const attr of WRAPPER_ATTRS) {
    if (wrapper.hasAttribute(attr)) {
      wrapper.removeAttribute(attr);
      changed = true;
    }
  }
  return changed;
};

/** Strips every select wrapper under `root`. */
export const stripComboboxWrappers = (root: ParentNode): void => {
  root.querySelectorAll('.v-field[role="combobox"], .v-field[aria-expanded], .v-field[aria-haspopup]').forEach((wrapper) => {
    stripComboboxWrapper(wrapper);
  });
};

/** Keeps wrappers clean as selects mount and as the menu activator sets aria-expanded again. Returns a stop function. */
export const installComboboxWrapperFix = (root: HTMLElement = document.body): (() => void) => {
  stripComboboxWrappers(root);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof Element) stripComboboxWrapper(record.target);
      else if (record.type === 'childList') {
        record.addedNodes.forEach((node) => {
          if (!(node instanceof Element)) return;
          if (isDuplicateWrapper(node)) stripComboboxWrapper(node);
          stripComboboxWrappers(node);
        });
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: [...WRAPPER_ATTRS] });
  return () => observer.disconnect();
};
