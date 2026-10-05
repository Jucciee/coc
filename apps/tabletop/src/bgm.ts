import type { RoomBgm } from '@coc/shared';

export const EMPTY_BGM: RoomBgm = { source: null, playing: false, loop: true, volume: .5, position: 0, startedAt: null, version: 0 };
export type BgmChanges = Partial<Pick<RoomBgm, 'source' | 'playing' | 'loop' | 'volume' | 'position'>>;

export function youtubeVideoId(input: string): string | null {
  try {
    const url = new URL(/^https?:\/\//i.test(input.trim()) ? input.trim() : 'https://' + input.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.toLowerCase(), parts = url.pathname.split('/').filter(Boolean);
    const id = host === 'youtu.be' ? parts[0] : ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)
      ? url.searchParams.get('v') || (['embed', 'shorts', 'live'].includes(parts[0]) ? parts[1] : '') : '';
    return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}

export function bgmPlayhead(state: RoomBgm, at = Date.now(), duration = 0): number {
  if (!state.source) return 0;
  const elapsed = state.playing && state.startedAt !== null ? Math.max(0, (at - state.startedAt) / 1000) : 0;
  const position = Math.max(0, state.position + elapsed);
  return Number.isFinite(duration) && duration > 0 ? state.loop ? position % duration : Math.min(position, duration) : position;
}
