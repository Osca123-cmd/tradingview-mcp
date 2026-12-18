/** Browser stand-in for node:path (GitHub Pages build). */
export function join(...parts) { return parts.filter(Boolean).join('/').replace(/\/+/g, '/'); }
export default { join };
