// Shared lightweight chrome for editing and preview; no editor dependencies.
export const dockStyles = `
.h-dock { position: fixed; top: 10px; right: 12px; z-index: 1000; display: flex; align-items: stretch; gap: 0; padding: 0; color: #f3f4f6; font: 14px/1.4 system-ui, sans-serif; color-scheme: dark; background: linear-gradient(180deg, #13151a 0%, rgba(19,21,26,.88) 100%); border: 1px solid #343841; border-radius: 9999px; box-shadow: 0 1px 2px #13151a4a, 0 4px 4px #13151a42, 0 10px 6px #13151a26; }
.h-dock [hidden] { display: none; }
.h-dock .h-preview-toggle { display: flex; align-items: center; gap: 7px; padding: 12px 14px; border-radius: 9999px; cursor: pointer; }
.h-dock:has(.h-save:not([hidden])) .h-preview-toggle { border-radius: 9999px 0 0 9999px; }
.h-dock .h-preview-toggle:hover { background: #ffffff20; }
.h-dock .h-preview-toggle input { appearance: auto; width: 14px; height: 14px; min-height: 0; margin: 0; padding: 0; accent-color: #bfc6d4; cursor: pointer; }
.h-dock button.h-save { align-self: stretch; min-height: 36px; margin: 0; padding: 8px 18px; border: 0; border-left: 1px solid #474e5e; border-radius: 0 9999px 9999px 0; background: #343841; color: inherit; font: inherit; cursor: pointer; }
.h-dock button.h-save:hover:not(:disabled) { background: #414756; }
.h-dock button.h-save:disabled { opacity: .45; cursor: default; }
.h-dock .h-preview-toggle:focus-within, .h-dock :is(button, input):focus-visible { outline: 2px solid #bfc6d4; outline-offset: 2px; }
@media (max-width: 1280px) { .h-dock { top: auto; bottom: 12px; } }
`;

// The toolbar can also be disabled in Astro's user preferences, which are not
// exposed in integration config. Keep Preview usable while its elements load.
export function createPreviewToggle({ native = true, checked = false, onChange }) {
  const label = document.createElement('label');
  label.className = 'h-preview-toggle';
  const fallback = document.createElement('input');
  fallback.type = 'checkbox';
  fallback.checked = checked;
  fallback.setAttribute('aria-label', 'Preview');
  fallback.addEventListener('change', () => onChange(fallback));
  const text = document.createElement('span');
  text.textContent = 'Preview';
  label.append(fallback, text);
  if (native) window.customElements.whenDefined('astro-dev-toolbar-toggle').then(() => {
    // Do not replace a control while its asynchronous change handler is running.
    if (fallback.disabled || !label.isConnected) return;
    const control = document.createElement('astro-dev-toolbar-toggle');
    control.toggleStyle = 'gray';
    const input = control.input;
    input.checked = fallback.checked;
    input.setAttribute('aria-label', 'Preview');
    input.addEventListener('change', () => onChange(input));
    fallback.replaceWith(control);
    label.addEventListener('click', event => {
      if (event.target === text || event.target === label) input.click();
    });
  });
  return label;
}
