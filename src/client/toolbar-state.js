// Shared by the injected editor and Astro's toolbar app. Only our own DOM and
// the public ToolbarAppEventTarget API cross this boundary.
let host;
let owner;

export function registerToolbar(next) {
  host = next;
  if (owner) host.mount(owner);
  return () => {
    if (host !== next) return;
    if (owner) owner.fallback();
    host = undefined;
  };
}
export function attachToolbarPanel(panel, callbacks) {
  const next = { panel, ...callbacks };
  owner = next;
  host?.mount(next);
  return {
    open(state) {
      if (!host) return false;
      host.toggle(state);
      return true;
    },
    notify(state) { host?.notify(state); },
    destroy() {
      if (owner !== next) return;
      host?.empty();
      owner = undefined;
    },
  };
}
