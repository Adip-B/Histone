// The lines in which servers log a request, in the ways of the common ones.

const METHOD = '(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)';

/** Each has the status in its first group. */
const FORMS = [
  // "GET / HTTP/1.1" 304 -   as Apache, nginx, Python, Django and uvicorn
  /\bHTTP\/\d(?:\.\d)?"?\s+(\d{3})\b/,
  // [404]: GET /   as PHP, and   304 GET /   as Tornado
  new RegExp(`(?:^|\\s|\\[)(\\d{3})\\]?:?\\s+${METHOD}\\s+\\S`),
  // GET /path 304 1.2 ms   as morgan, Next.js and Flask's shorter one
  new RegExp(`\\b${METHOD}\\s+"?\\S+"?\\s+(?:[-=]+>?\\s+)?(\\d{3})\\b`),
  // | 304 |  1.2ms | ::1 | GET "/"   as Gin
  new RegExp(`\\|\\s*(\\d{3})\\s*\\|.*\\b${METHOD}\\b`),
  // Completed 304 Not Modified in 5ms   as Rails
  /\bCompleted (\d{3})\b/,
];

/** The status a request was answered with, or 0 if the line isn't about one. */
export function statusOf(line) {
  // Most lines have no such number, and this is quicker.
  if (!/\b[1-5]\d\d\b/.test(line)) return 0;
  for (const form of FORMS) {
    const status = Number(form.exec(line)?.[1]);
    if (status >= 100 && status < 600) return status;
  }
  return 0;
}

export const isNotModified = (line) => statusOf(line) === 304;
export const isError = (line) => statusOf(line) >= 400;
