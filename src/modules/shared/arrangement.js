// The rules for which modules the sidebar shows, and in which order.
//
// Settings can come from an older or newer version of the app, so they may name
// modules that don't exist and lack some that do.

/**
 * Settings that fit the modules there are: each is in the order once, at least one
 * is visible, and the one shown at launch isn't hidden.
 */
export function tidy(settings, ids) {
  const known = (settings.moduleOrder ?? []).filter((id) => ids.includes(id));
  const moduleOrder = [...new Set([...known, ...ids])];
  const hidden = moduleOrder.filter((id) => settings.hiddenModules?.includes(id));
  // Something has to be left to click.
  const hiddenModules = hidden.length < moduleOrder.length ? hidden : hidden.slice(1);
  const visible = moduleOrder.filter((id) => !hiddenModules.includes(id));
  const defaultModule = visible.includes(settings.defaultModule)
    ? settings.defaultModule
    : visible[0];
  return { ...settings, moduleOrder, hiddenModules, defaultModule };
}

export const visibleModules = ({ moduleOrder, hiddenModules }) =>
  moduleOrder.filter((id) => !hiddenModules.includes(id));

/** The order after taking one out and putting it back in at a gap (0 is the top). */
export function moveTo(order, id, gap) {
  const from = order.indexOf(id);
  const rest = order.filter((other) => other !== id);
  rest.splice(gap > from ? gap - 1 : gap, 0, id);
  return rest;
}
