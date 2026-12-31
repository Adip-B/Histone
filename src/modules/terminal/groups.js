// Groups of tabs. A group is an object that its tabs point to with `group`; it
// exists for as long as one of them does. Its tabs always sit side by side.

/** Adds a tab: behind the others of its group, or else at the end. */
export function add(tabs, tab) {
  const last = lastOf(tabs, tab.group);
  tabs.splice(last < 0 ? tabs.length : last + 1, 0, tab);
}

/**
 * Moves a tab into a group, or out of its group if `group` is null. It lands
 * behind the group it joins, or behind the one it leaves.
 */
export function regroup(tabs, tab, group) {
  const at = tabs.indexOf(tab);
  tabs.splice(at, 1);
  let last = lastOf(tabs, group);
  if (last < 0) last = lastOf(tabs, tab.group);
  tabs.splice(last < 0 ? at : last + 1, 0, tab);
  tab.group = group;
}

export function groupsOf(tabs) {
  return [...new Set(tabs.map(({ group }) => group))].filter(Boolean);
}

export function membersOf(tabs, group) {
  return tabs.filter((tab) => tab.group === group);
}

/** "Group 1", or the next number that isn't taken. */
export function freeName(tabs) {
  const taken = new Set(groupsOf(tabs).map(({ name }) => name));
  let number = 1;
  while (taken.has(`Group ${number}`)) number += 1;
  return `Group ${number}`;
}

function lastOf(tabs, group) {
  return group ? tabs.findLastIndex((tab) => tab.group === group) : -1;
}
