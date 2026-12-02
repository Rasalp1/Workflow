/**
 * Appends a GitHub avatar size query parameter (`s=<px>`) when applicable so
 * small 16–20px UI avatars download ~2 KB instead of full 460×460 PNGs.
 */
export function getSizedAvatarUrl(url: string, size = 48): string {
  if (!url) return url;
  if (!url.includes('avatars.githubusercontent.com')) return url;
  if (/[?&]s=\d+/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}s=${size}`;
}
