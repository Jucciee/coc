import { useEffect, useRef, useState } from 'react';
import { Music2, Pause, Play, Settings2, Square, Upload, Volume2, VolumeX } from 'lucide-react';
import type { RoomBgm } from '@coc/shared';
import { bgmPlayhead, EMPTY_BGM, youtubeVideoId, type BgmChanges } from './bgm';
import './bgm.css';

interface YoutubePlayer {
  playVideo(): void; pauseVideo(): void; seekTo(seconds: number, ahead: boolean): void;
  setVolume(value: number): void; getDuration(): number; getCurrentTime(): number; getPlayerState(): number;
  getIframe(): HTMLIFrameElement; destroy(): void;
}
interface YoutubeOptions {
  videoId: string; width: number; height: number; playerVars: Record<string, string | number>;
  events: { onReady(event: { target: YoutubePlayer }): void; onStateChange(event: { data: number; target: YoutubePlayer }): void; onError(event: { data: number }): void; onAutoplayBlocked(): void };
}
type YoutubeApi = { Player: new (target: HTMLElement, options: YoutubeOptions) => YoutubePlayer };
const ytWindow = () => window as Window & { YT?: YoutubeApi; onYouTubeIframeAPIReady?: () => void };
let youtubeLoading: Promise<YoutubeApi> | null = null;
function loadYoutube(): Promise<YoutubeApi> {
  if (ytWindow().YT?.Player) return Promise.resolve(ytWindow().YT!);
  if (youtubeLoading) return youtubeLoading;
  youtubeLoading = new Promise((resolve, reject) => {
    const previous = ytWindow().onYouTubeIframeAPIReady;
    const finish = () => { if (ytWindow().YT?.Player) { clearTimeout(timeout); resolve(ytWindow().YT!); } };
    ytWindow().onYouTubeIframeAPIReady = () => { previous?.(); finish(); };
    const timeout = setTimeout(() => { youtubeLoading = null; script?.remove(); reject(new Error('유튜브에 연결하지 못했습니다. 소리를 껐다 켜서 다시 연결하세요.')); }, 15000);
    let script = document.querySelector<HTMLScriptElement>('script[data-coc-youtube]');
    if (!script) { script = document.createElement('script'); script.dataset.cocYoutube = ''; script.src = 'https://www.youtube.com/iframe_api'; script.async = true; document.head.appendChild(script); }
    script.addEventListener('error', () => { clearTimeout(timeout); youtubeLoading = null; script?.remove(); reject(new Error('유튜브에 연결하지 못했습니다.')); }, { once: true });
  });
  return youtubeLoading;
}

export function BgmPanel({ bgm = EMPTY_BGM, isGM, connected, busy, roomId, token, onChange, onUpload }: {
  bgm?: RoomBgm; isGM: boolean; connected: boolean; busy: boolean; roomId: string; token: string;
  onChange(changes: BgmChanges): Promise<boolean>; onUpload(file: File): Promise<boolean>;
}) {
  const [enabled, setEnabled] = useState(() => { try { return localStorage.getItem('coc-bgm-enabled-v1') === 'true'; } catch { return false; } });
  const [localVolume, setLocalVolume] = useState(() => { try { const value = Number(localStorage.getItem('coc-bgm-volume-v1') ?? 1); return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1; } catch { return 1; } });
  const [youtubeLink, setYoutubeLink] = useState(''), [error, setError] = useState(''), [blocked, setBlocked] = useState(false), [loading, setLoading] = useState(false);
  const [audioUrl, setAudioUrl] = useState(''), [globalVolume, setGlobalVolume] = useState(bgm.volume), [seek, setSeek] = useState(String(bgm.position));
  const audioRef = useRef<HTMLAudioElement>(null), youtubeHost = useRef<HTMLDivElement>(null), youtubeRef = useRef<YoutubePlayer | null>(null), bgmRef = useRef(bgm), changeRef = useRef(onChange), enabledRef = useRef(enabled), volumeRef = useRef(localVolume), seekDirty = useRef(false);
  const audioSourceRef = useRef('');
  const pausedYoutubeSeek = useRef<number | null>(null);
  bgmRef.current = bgm; changeRef.current = onChange; enabledRef.current = enabled; volumeRef.current = localVolume;
  const editable = connected && !busy, sourceId = bgm.source?.type === 'upload' ? bgm.source.assetId : bgm.source?.type === 'youtube' ? bgm.source.videoId : '';

  useEffect(() => { setGlobalVolume(bgm.volume); if (!seekDirty.current) setSeek(String(Math.round(bgmPlayhead(bgm)))); }, [bgm.version]);
  useEffect(() => { try { localStorage.setItem('coc-bgm-enabled-v1', String(enabled)); localStorage.setItem('coc-bgm-volume-v1', String(localVolume)); } catch {} }, [enabled, localVolume]);
  useEffect(() => {
    setError(''); setBlocked(false); setAudioUrl(''); setLoading(false);
    audioSourceRef.current = '';
    audioRef.current?.pause();
    if (bgm.source?.type !== 'upload') return;
    const assetId = bgm.source.assetId;
    const controller = new AbortController(); let objectUrl = ''; setLoading(true);
    void fetch(`/api/rooms/${roomId}/bgm/assets/${bgm.source.assetId}`, { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal }).then(async response => {
      if (!response.ok) throw new Error('업로드한 BGM을 불러오지 못했습니다.');
      const blob = await response.blob(); if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob); audioSourceRef.current = assetId; setAudioUrl(objectUrl);
    }).catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'BGM을 불러오지 못했습니다.'); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [roomId, token, sourceId, bgm.source?.type]);

  function applyAudio(seekToPosition = true) {
    const audio = audioRef.current, state = bgmRef.current; if (!audio) return;
    if (state.source?.type !== 'upload' || audioSourceRef.current !== state.source.assetId || !audio.src) { audio.pause(); return; }
    audio.loop = state.loop; audio.volume = state.volume * volumeRef.current;
    if (!enabledRef.current || !state.playing) { audio.pause(); if (!state.playing && audio.readyState > 0) audio.currentTime = bgmPlayhead(state, Date.now(), audio.duration); return; }
    if (audio.readyState > 0 && seekToPosition) audio.currentTime = bgmPlayhead(state, Date.now(), audio.duration);
    if (!state.loop && Number.isFinite(audio.duration) && audio.currentTime >= audio.duration - .02) { audio.pause(); return; }
    void audio.play().then(() => setBlocked(false)).catch(() => setBlocked(true));
  }
  function applyYoutube(seekToPosition = true) {
    const player = youtubeRef.current, state = bgmRef.current; if (!player) return;
    if (state.source?.type !== 'youtube') { pausedYoutubeSeek.current = null; player.pauseVideo(); return; }
    player.setVolume(Math.round(state.volume * volumeRef.current * 100));
    const shouldPlay = enabledRef.current && state.playing;
    const position = bgmPlayhead(state, Date.now(), player.getDuration());
    const needsSeek = seekToPosition && Math.abs(player.getCurrentTime() - position) > .75;
    if (shouldPlay) { pausedYoutubeSeek.current = null; if (needsSeek) player.seekTo(position, true); player.playVideo(); }
    else {
      // seekTo from a playing/buffering state starts playback. Wait for pause
      // acknowledgement before applying a paused position change.
      pausedYoutubeSeek.current = needsSeek ? position : null;
      player.pauseVideo();
      if (player.getPlayerState() === 2 && pausedYoutubeSeek.current !== null) { const at = pausedYoutubeSeek.current; pausedYoutubeSeek.current = null; player.seekTo(at, true); }
    }
  }
  useEffect(() => { applyAudio(); applyYoutube(); }, [bgm.version, audioUrl]);
  useEffect(() => {
    const audio = audioRef.current; if (audio) audio.volume = bgm.volume * localVolume;
    youtubeRef.current?.setVolume(Math.round(bgm.volume * localVolume * 100));
  }, [bgm.volume, localVolume]);
  useEffect(() => { applyAudio(false); applyYoutube(false); }, [enabled]);
  useEffect(() => {
    if (!enabled || bgm.source?.type !== 'youtube' || !youtubeHost.current) return;
    let cancelled = false; const videoId = bgm.source.videoId, host = youtubeHost.current; setLoading(true);
    const child = document.createElement('div'); host.appendChild(child);
    void loadYoutube().then(api => {
      if (cancelled) return;
      const player = new api.Player(child, { videoId, width: 200, height: 200, playerVars: { autoplay: 0, controls: 0, playsinline: 1, enablejsapi: 1, origin: location.origin }, events: {
        onReady: event => { if (cancelled) return; youtubeRef.current = event.target; const frame = event.target.getIframe(); frame.setAttribute('allow', 'autoplay; encrypted-media'); frame.referrerPolicy = 'strict-origin-when-cross-origin'; frame.tabIndex = -1; frame.setAttribute('aria-hidden', 'true'); setLoading(false); applyYoutube(); },
        onStateChange: event => { if (cancelled) return; if ((event.data === 1 || event.data === 3) && (!enabledRef.current || !bgmRef.current.playing)) { event.target.pauseVideo(); return; } if (event.data === 2 && !bgmRef.current.playing && pausedYoutubeSeek.current !== null) { const at = pausedYoutubeSeek.current; pausedYoutubeSeek.current = null; event.target.seekTo(at, true); } if (event.data === 1) setBlocked(false); if (event.data === 0 && bgmRef.current.playing) { if (bgmRef.current.loop) { event.target.seekTo(0, true); event.target.playVideo(); } else if (isGM) void changeRef.current({ playing: false, position: event.target.getDuration() }); } },
        onError: event => { if (!cancelled) { setLoading(false); setError([101,150].includes(event.data) ? '이 영상은 외부 재생을 허용하지 않습니다. 다른 링크를 선택하세요.' : '유튜브 BGM을 재생하지 못했습니다. 링크와 연결을 확인하세요.'); } },
        onAutoplayBlocked: () => { if (!cancelled) setBlocked(true); },
      } });
      youtubeRef.current = player;
    }).catch(reason => { if (!cancelled) { setLoading(false); setError(reason instanceof Error ? reason.message : '유튜브에 연결하지 못했습니다.'); } });
    return () => { cancelled = true; youtubeRef.current?.destroy(); youtubeRef.current = null; host.replaceChildren(); };
  }, [enabled, sourceId, bgm.source?.type, isGM]);
  useEffect(() => {
    if (!enabled || !bgm.playing) return;
    const timer = setInterval(() => {
      const audio = audioRef.current, player = youtubeRef.current, state = bgmRef.current;
      if (audio && audio.readyState > 0 && !audio.paused && Math.abs(audio.currentTime - bgmPlayhead(state, Date.now(), audio.duration)) > 2) audio.currentTime = bgmPlayhead(state, Date.now(), audio.duration);
      if (player && Math.abs(player.getCurrentTime() - bgmPlayhead(state, Date.now(), player.getDuration())) > 2) applyYoutube();
    }, 5000); return () => clearInterval(timer);
  }, [enabled, bgm.playing, sourceId]);

  function enableSound() { enabledRef.current = true; setEnabled(true); setBlocked(false); applyAudio(); applyYoutube(); }
  async function addYoutube() { const id = youtubeVideoId(youtubeLink); if (!id) { setError('유튜브 영상 링크를 입력하세요.'); return; } setError(''); enableSound(); if (await onChange({ source: { type: 'youtube', videoId: id, name: '유튜브 BGM' }, playing: true })) setYoutubeLink(''); }
  function commitVolume() { if (editable && globalVolume !== bgmRef.current.volume) void onChange({ volume: globalVolume }); }
  function commitSeek() { if (!seekDirty.current) return; seekDirty.current = false; const position = Number(seek); if (editable && Number.isFinite(position) && position >= 0 && position <= 86400) void onChange({ position }); }

  return <section className="bgm-strip" aria-label="배경 음악" data-testid="bgm-panel">
    <Music2 size={15}/><span className="bgm-name" title={bgm.source?.name}>{bgm.source?.name || 'BGM 대기'}<small>{loading ? '불러오는 중' : bgm.source ? bgm.playing ? '재생 중' : '일시정지' : ''}</small></span>
    {bgm.source && <><button className="bgm-local-toggle" onClick={() => enabled && !blocked ? setEnabled(false) : enableSound()} aria-label={enabled && !blocked ? '내 BGM 소리 끄기' : 'BGM 소리 켜기'}>{enabled && !blocked ? <Volume2 size={14}/> : <VolumeX size={14}/>}<span>{enabled && !blocked ? '소리 켜짐' : '소리 켜기'}</span></button><input className="bgm-local-volume" aria-label="내 BGM 음량" title="내 BGM 음량" type="range" min={0} max={1} step={.05} value={localVolume} onChange={event => setLocalVolume(Number(event.target.value))}/></>}
    {isGM && <details className="bgm-settings"><summary><Settings2 size={14}/> BGM 설정</summary><div className="bgm-settings-body"><h3>배경 음악</h3><label className="button button-quiet bgm-upload"><Upload size={14}/> 음악 파일 업로드<input data-testid="bgm-upload" type="file" accept=".mp3,.wav,.ogg,.m4a,.flac,audio/*" disabled={!editable} onChange={event => { const file = event.currentTarget.files?.[0]; if (file) { enableSound(); void onUpload(file); } event.currentTarget.value = ''; }}/></label><div className="bgm-youtube-entry"><input aria-label="유튜브 BGM 링크" value={youtubeLink} placeholder="유튜브 영상 링크" onChange={event => setYoutubeLink(event.target.value)}/><button className="button button-quiet" disabled={!editable || !youtubeLink.trim()} onClick={() => void addYoutube()}>링크 적용</button></div><div className="bgm-playback"><button aria-label={bgm.playing ? 'BGM 일시정지' : 'BGM 재생'} disabled={!editable || !bgm.source} onClick={() => { if (!bgm.playing) enableSound(); void onChange({ playing: !bgm.playing }); }}>{bgm.playing ? <Pause size={15}/> : <Play size={15}/>} {bgm.playing ? '일시정지' : '재생'}</button><button aria-label="BGM 정지" disabled={!editable || !bgm.source} onClick={() => void onChange({ playing: false, position: 0 })}><Square size={14}/> 정지</button><button disabled={!editable || !bgm.source} onClick={() => void onChange({ source: null, playing: false })}>BGM 제거</button></div><label className="bgm-field">전체 BGM 음량<input aria-label="전체 BGM 음량" type="range" min={0} max={1} step={.05} value={globalVolume} disabled={!editable} onChange={event => setGlobalVolume(Number(event.target.value))} onPointerUp={commitVolume} onKeyUp={commitVolume} onBlur={commitVolume}/><output>{Math.round(globalVolume * 100)}%</output></label><label className="bgm-field">재생 위치(초)<input aria-label="BGM 재생 위치" type="number" min={0} max={86400} step={1} disabled={!editable || !bgm.source} value={seek} onChange={event => { seekDirty.current = true; setSeek(event.target.value); }} onBlur={commitSeek} onKeyDown={event => { if (event.key === 'Enter') commitSeek(); }}/></label><label className="bgm-loop"><input aria-label="BGM 반복 재생" type="checkbox" checked={bgm.loop} disabled={!editable} onChange={event => void onChange({ loop: event.target.checked })}/> 반복 재생</label><p>참가자는 처음 한 번 소리를 켜면 이후 음악 변경을 함께 듣습니다.</p></div></details>}
    {(error || blocked) && <span className="bgm-error" role="status" title={error || '브라우저에서 재생을 허용하려면 소리 켜기를 누르세요.'}>{error || '소리 켜기를 눌러 재생하세요.'}</span>}
    <audio ref={audioRef} data-testid="bgm-audio" src={audioUrl || undefined} preload="auto" hidden onLoadedMetadata={() => applyAudio()} onError={() => audioUrl && setError('브라우저가 이 음악 파일을 재생하지 못했습니다. 다른 형식으로 업로드하세요.')} onEnded={() => isGM && !bgm.loop && bgm.playing && void onChange({ playing: false, position: audioRef.current?.duration || 0 })}/>
    <div ref={youtubeHost} className="bgm-youtube-hidden" data-testid="bgm-youtube-hidden" aria-hidden="true"/>
  </section>;
}
