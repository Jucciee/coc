export type Attributes = Record<'str' | 'con' | 'siz' | 'dex' | 'app' | 'int' | 'pow' | 'edu', number>;
export interface Pool { current: number; max: number }
export interface CharacterBackgroundDetails {
  appearance: string; beliefs: string; importantPeople: string; meaningfulPlaces: string;
  possessions: string; traits: string; injuries: string; phobias: string; magicalExperience: string;
}
export interface CharacterRelationship { id: string; person: string; relationship: string; description: string }
export interface CharacterData {
  name: string; age: number; occupation: string; residence: string; birthplace: string;
  portrait: string; attributes: Attributes; skills: Record<string, number>;
  hp: Pool; mp: Pool; san: Pool; luck: Pool;
  background: string; equipment: string; notes: string;
  backgroundDetails?: CharacterBackgroundDetails;
  relationships?: CharacterRelationship[];
  maxSkillValue?: number;
  occupationSkillBudget?: number;
  personalSkillBudget?: number;
}
export interface CharacterFile { format: 'coc-character'; schemaVersion: 1; ruleset: 'coc7'; character: CharacterData }
export interface Character { id: string; ownerId: string | null; isNpc: boolean; approved: boolean; version: number; data: CharacterData; gmNotes?: string }
export interface Participant { id: string; nickname: string; role: 'gm' | 'player'; online: boolean; kicked?: boolean }
export interface Grid { enabled: boolean; size: number; color: string; snap?: boolean }
export interface MapPoint { x: number; y: number }
export const DEFAULT_MAP_STROKE_WIDTH = 12;
export const MAX_MAP_STROKE_WIDTH = 256;
export const MAX_MAP_FONT_SIZE = 4096;
export const MIN_MAP_ZOOM = .05;
export const MAX_MAP_ZOOM = 4;
export interface MapObject {
  id: string; type: 'rect' | 'line' | 'text' | 'image' | 'path'; layer: 'public' | 'gm';
  x: number; y: number; width: number; height: number; rotation: number; color: string; text: string; assetId?: string; points?: MapPoint[]; opacity?: number; strokeWidth?: number; fontSize?: number;
}
export interface Token { id: string; name: string; x: number; y: number; size: number; color: string; characterId: string | null; ownerId: string | null; layer: 'public' | 'gm'; version: number; assetId?: string }
export function tokenOwnerId(token: Token, characters: readonly Pick<Character, 'id' | 'ownerId'>[]): string | null {
  if (!token.characterId) return token.ownerId;
  const character = characters.find(item => item.id === token.characterId);
  return character ? character.ownerId : token.ownerId;
}
export interface Scene { id: string; name: string; width: number; height: number; grid: Grid; backgroundAssetId: string | null; objects: MapObject[]; tokens: Token[]; gmNotes?: string; defaultZoom?: number; version: number }
export interface RoomSummary { id: string; name: string; updatedAt: string }
export type Difficulty = 'regular' | 'hard' | 'extreme';
export interface PercentileResult { value: number; unit: number; tens: number[]; selectedTen: number; target: number; difficulty: Difficulty; modifier: number; outcome: string; passed: boolean; threshold: number }
export interface DiceResult { expression: string; values: number[]; modifier: number; total: number }
export interface Message { id: string; senderId: string; sender: string; characterId: string | null; text: string; kind: 'chat' | 'roll' | 'system'; recipientId: string | null; createdAt: string; roll?: PercentileResult | DiceResult; label?: string }
export type BgmSource = { type: 'upload'; assetId: string; name: string } | { type: 'youtube'; videoId: string; name: string };
export interface RoomBgm { source: BgmSource | null; playing: boolean; loop: boolean; volume: number; position: number; startedAt: number | null; version: number }
export interface RoomSnapshot { id: string; name: string; revision: number; activeSceneId: string | null; participants: Participant[]; characters: Character[]; scenes: Scene[]; messages: Message[]; savedAt: string; bgm?: RoomBgm }
export interface SessionResponse { token: string; participant: Participant; roomId?: string; recoveryCode?: string }
export type TunnelStatus = { state: 'off' | 'waiting' | 'starting' | 'offline' } | { state: 'ready'; url: string };
export type TunnelSettings = TunnelStatus & { enabled: boolean };
export interface ServerInfo { initialized: boolean; host: string; port: number; publicUrl: string; dataDir?: string; tunnel?: TunnelSettings; version: string }
export interface MapManifest { format: 'coc-map'; schemaVersion: 1; scene: Scene; assets: Record<string, { path: string; mime: string }> }
export interface MapBundle { manifest: MapManifest; assets: Record<string, Uint8Array> }
