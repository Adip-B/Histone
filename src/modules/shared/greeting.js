// What Home says at the top.

/** By the hour, from 0 to 23. */
function partOfDay(hour) {
  if (hour >= 5 && hour < 12) return 'Good morning';
  if (hour >= 12 && hour < 18) return 'Good afternoon';
  return 'Good evening';
}

/** Without a name, it is only the title. */
export function greet(name, now = new Date()) {
  return name ? `${partOfDay(now.getHours())}, ${name}` : 'Home';
}
