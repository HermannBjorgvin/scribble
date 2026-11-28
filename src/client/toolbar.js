import { registerToolbar } from './toolbar-state.js';
import css from './editor.css?inline';
import toolbarCss from './toolbar.css?inline';
import { defineToolbarApp } from 'astro/toolbar';

export default defineToolbarApp({
  init(canvas, app) {
    const windowElement = document.createElement('astro-dev-toolbar-window');
    const style = document.createElement('style');
    style.textContent = `${css}\n${toolbarCss}`;
    const wrapper = document.createElement('div');
    wrapper.className = 'h-editor-ui h-toolbar-panel';
    const empty = document.createElement('p');
    empty.textContent = 'Open an editable post to use Scribble. Turn off Preview to edit.';
    wrapper.append(empty);
    windowElement.append(style, wrapper);
    canvas.append(windowElement);
    let current;
    let opened = false;
    const detach = registerToolbar({
      mount(owner) {
        current = owner;
        wrapper.replaceChildren(owner.panel);
        owner.panel.hidden = false;
        owner.mounted();
        if (opened) owner.opened();
      },
      empty() {
        current = undefined;
        wrapper.replaceChildren(empty);
        app.toggleNotification({ state: false });
      },
      toggle(state) { app.toggleState({ state }); },
      notify(state) { app.toggleNotification(state ? { state: true, level: 'info' } : { state: false }); },
    });
    app.onToggled(({ state }) => {
      opened = state;
      if (state) current?.opened();
    });
    app.onToolbarPlacementUpdated(({ placement }) => { windowElement.placement = placement; });
    if (import.meta.hot) import.meta.hot.dispose(detach);
  },
});
