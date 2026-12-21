# Implementation contract

All agents read PLAN.md. Stack: Node 24 built-in node:sqlite, Express 5, Socket.IO 4, React 19 + Vite + TypeScript, fflate ZIP. No native node modules. Root owns package.json, tsconfig.json, packages/shared, integration tests, deployment scripts/docs. Keep your changes in assigned folders. All shared types are in @coc/shared (packages/shared/src/index.ts). ES modules throughout.

## Map import, room selection, and Quick Tunnel

GM login opens the room desk. The desk can create a room or open a stored room. A direct room URL opens the selected room. Each room stores its own invite, scenes, characters, chat, and BGM. A player opening an explicit invite can join a different room.

`Scene.defaultZoom` is optional and accepts values from 0.05 to 4. It is saved in map ZIP files and applied when opening the scene. The import dialog previews the map and can replace an explicitly selected scene with a single map.

- POST /api/rooms/:roomId/scenes/:id/replace-map accepts a single raw map ZIP with X-Scene-Version and X-Request-Id. GM only. The server checks the current scene version, resolves assets and remaps entity IDs transactionally, and keeps the scene ID and active scene selection.
- PATCH /api/tunnel {enabled:boolean} saves the GM's server-wide Quick Tunnel preference in SQLite. Startup restores the saved value after GM setup. The tunnel launcher provides an enabled default for a fresh data folder. ServerInfo and room invites use the managed URL after the HTTPS probe succeeds. Socket.IO clients connect with HTTP polling and upgrade to WebSocket when available.

## 0.4.2 additions

The map SVG sits inside a grid surface with max-content dimensions and 100% minimum width/height. The surface fills the viewport when the map is smaller, centering the map on each axis, and expands to contain the full SVG when zoomed larger. Viewport alignment stays start/block so oversized content never gets a negative scroll origin. Fit calculations subtract SVG borders to avoid unnecessary scrollbars. SVG screen matrices account for the centered offset in all drawing and pointer gestures.

## 0.4.1 additions

Map inspector space is always reserved, including an empty selection placeholder, and controls scroll within it. SVG origin alignment must explicitly override legacy place-items centering in the scroll viewport. Viewport padding accepts hand/right/middle/Space pointer panning; pan events bubble to one viewport move/up handler. Undo/redo toolbar buttons and keyboard shortcuts ignore editable fields, IME composition, active gestures, disconnected state and in-flight writes.

Map history is per scene and local to the current browser session, with 50 undo/redo entries. Only acknowledged map edits are recorded. Each entry stores field-level scene/grid/object/token differences, while insert/delete snapshots retain IDs and array order. Replay fetches the latest room snapshot, checks expected changed fields, merges unrelated edits, and persists via the usual optimistic-version and idempotent mutation paths. GM replay uses scene PATCH; participants may replay only owned token x/y changes through token PATCH. Versions remain server-owned: GM scene PATCH keeps unchanged token versions, increments changed ones, and gives restored tokens a newer version. Reload/logout discard local history; room/scene/character deletion, chat, dice, zoom and panning are outside its scope.

## 0.4.0 additions

Map SVG dimensions use world pixels multiplied by the local zoom, with no inherited maximum height and no percentage-width dependency. Fit view preserves the background aspect ratio; 1:1 means one original pixel per CSS pixel. Wheel zoom preserves the pointer anchor. World bounds clip drawings and full-world grid overlays. Draw style is selected before drawing, with optional MapObject.strokeWidth (1..64) and opacity (0..1). Text is entered in a readable map editor rather than a browser dialog. Token labels have bounded font sizes and wrap long content.

Scene dimensions derive from PNG/JPEG/WebP background headers on the server; blank new scenes use 1600x900, and existing blank scenes retain their saved dimensions. Valid background dimensions allow 1..20,000 pixels. Client scene settings expose name and read-only background dimensions and close after successful save. Roll character selection is independent from the character sheet window. Self-profile names synchronize through room revisions and update stored client session metadata.

- POST /api/profile {nickname,requestId} -> {participant}; authenticated self only; trims 1..80 characters, preserves sessions/recovery codes and historical message names, supports idempotent retries.
- POST /api/rooms/:roomId/scenes/:id/delete {version,requestId} -> {ok:true,activeSceneId}; GM only; transactionally removes the scene, changes the active scene to a remaining scene or null, and synchronizes members. Replay is checked before missing/version checks.

## 0.3.0 additions

Map gestures preview with requestAnimationFrame and persist once on pointer release. Keep drawing tools active, place objects at the pointer, allow drag rotation and numeric rotation, optional MapObject.opacity (0..1), expanded freehand hit regions, and anchored scrollable map zoom/panning. Default token size is 112; all token labels scale with its size and the SVG viewport. Scene settings are supplied to MapBoard as sceneSettings beside drawing tools. Initialized servers default to the player join gate, with explicit GM login.

Skill accounting derives spent points above current dynamic baselines (own language = EDU, dodge = floor(DEX/2)); manual increases and automatic allocation use the combined occupation/personal budget and skill maximum. Decreases refund points. Attribute changes rebase the affected defaults; legacy over-budget data remains visible and blocks increases.

RoomSnapshot.bgm is optional for legacy callers and contains source, playing, loop, volume, position, startedAt (server epoch milliseconds), version. SQLite room_bgm and bgm_assets persist controls and authorized audio metadata. Every playing control update rebases position and startedAt together, so volume/loop changes do not count elapsed time twice. A cleared source resets playback. Audio uploads are raw files up to 25MiB with signature validation and UTF-8 safe filenames; downloads support ranges. Clients use authenticated Blob URLs for audio and the official YouTube IFrame Player API in an offscreen 200x200 iframe. Each participant enables audio locally; local volume/mute does not mutate room state.

- POST /api/rooms/:roomId/characters/:id/delete {version?,requestId} -> {ok:true}; GM or owner. Transactionally removes the character and linked tokens in all scenes, preserves historical messages, replays idempotently.
- POST /api/rooms/:roomId/bgm/assets; GM raw audio with X-File-Name (URI encoded) and X-Request-Id -> {id,name,mime,url}.
- GET /api/rooms/:roomId/bgm/assets/:id; authorized room member, audio bytes or range response.
- PATCH /api/rooms/:roomId/bgm {source?,playing?,loop?,volume?,position?,version,requestId} -> RoomBgm; GM only, version conflicts and idempotent retries.

## 0.2.0 additions

The server creates at most one room, retaining any legacy room data. Join accepts an invite code or full invite URL. CharacterData allows optional backgroundDetails, relationships, maxSkillValue, occupationSkillBudget and personalSkillBudget, with legacy defaults and private-field redaction. Scene.grid supports optional snap; MapObject supports path and points. Tabletop owns a MapBoard, a resizable FloatingWindow, collapsible/resizable rails and chat dice commands. HTTP snapshots and socket patches use monotonic room revisions; failed movement reloads authoritative state and clears previews. The map distinguishes actual connection state from an in-flight mutation so saving does not change its layout. Full-map download contains one portable .cocmap.zip per scene.

## Shared modules (agent: formats)

- @coc/coc-rules: ATTRIBUTE_LABELS, DEFAULT_SKILLS (Record<string, number>), createDefaultCharacter(): CharacterData, deriveStats(attributes, age?): {hp:number,mp:number,san:number,build:number,damageBonus:string,movement:number}, generateAttributes(rng?): Attributes, evaluatePercentile(value:number,target:number,difficulty?:Difficulty): {outcome:string,passed:boolean,threshold:number}, rollPercentile(target:number,difficulty?:Difficulty,modifier?:number,rng?:()=>number): PercentileResult, rollDice(expression:string,rng?:()=>number): DiceResult. RNG returns [0,1); dice modifier -2..2 means penalty negative, bonus positive.
- @coc/character-format: parseCharacterFile(input:unknown|string): CharacterFile (throws readable Korean validation errors, sanitize allowlisted fields), exportCharacterFile(data:CharacterData): CharacterFile; validateCharacterData(input:unknown): CharacterData; no imported IDs, ownership, GM notes or roles. Accept legacy schemaVersion 0 by safe migration. Limits: file 4MB, portrait PNG/JPEG/WebP <=2MB dataURI, string bounds, numbers finite, skills 0..99, pools bounded 0..max (SAN <=99). Reject SVG portraits.
- @coc/map-format: encodeMapBundle(bundle:MapBundle): Uint8Array, decodeMapBundle(bytes:Uint8Array): MapBundle, validateScene(input:unknown): Scene. fflate zip, no absolute/external/traversal asset refs; max compressed 25MB / expanded 50MB / 100 assets; validate magic signatures PNG/JPEG/WebP; layers, ranges, versions. Export removes characterId/ownerId and assigns fresh IDs on server import. Assets keyed by old ID in manifest and result, bytes in assets record. Preserve GM layers/notes in GM-only map. Pure browser/server shared code.

## REST contract (agent: backend)

Bearer token via Authorization, Socket.IO handshake auth.token. All errors {error:string,code?:string} HTTP appropriate. JSON requests except map ZIP raw/octet-stream. state snapshots per requester, no hidden scene/layer/asset/notes/whisper leakage. Persist SQLite transaction before acknowledgement. Own sessions, idempotency, revisions; disconnect kicked sessions immediately.

- GET /api/info -> ServerInfo; GET /api/health -> {ok:true}
- POST /api/setup {password,nickname?} -> SessionResponse; only uninitialized; POST /api/login {password} -> SessionResponse; POST /api/logout -> {ok:true}
- GET /api/rooms -> RoomSummary[] (GM); POST /api/rooms {name,requestId} -> RoomSummary (GM)
- POST /api/join {invite,nickname,recoveryCode?} -> SessionResponse (new participant or recovered participant); recovery must work after restart. No auto GM promotion.
- GET /api/rooms/:roomId/state -> RoomSnapshot (GM or authorized member)
- POST /api/rooms/:roomId/invite {rotate?:boolean} -> {invite:string,url:string}; default get current invite; rotate invalidates old link
- POST /api/rooms/:roomId/kick {participantId,requestId} -> {ok:true}
- POST /api/rooms/:roomId/characters {file:CharacterFile,isNpc?:boolean,requestId} -> Character; new owner from session, GM may ownerId via body; player imports pending approval
- PATCH /api/rooms/:roomId/characters/:id {data?:CharacterData,ownerId?:string|null,approved?:boolean,gmNotes?:string,version:number,requestId} -> Character (owner or GM; assignment GM-only)
- GET /api/rooms/:roomId/characters/:id/export -> CharacterFile (owner or GM)
- POST /api/rooms/:roomId/messages {text,recipientId?:string|null,characterId?:string|null,requestId} -> Message; whispers only player to GM or GM to player, no player to player
- POST /api/rooms/:roomId/rolls {characterId?:string,label?:string,skill?:string,attribute?:keyof Attributes,pool?:'san'|'luck',target?:number,expression?:string,difficulty?:Difficulty,modifier?:number,recipientId?:string|null,requestId} -> Message; character check target from server sheet, general dice okay; SAN loss never automatic
- POST /api/rooms/:roomId/scenes {name,duplicateId?,requestId} -> Scene (GM)
- PATCH /api/rooms/:roomId/scenes/:id {scene:Scene,version:number,requestId} -> Scene (GM); validate object assets and ownership fields
- POST /api/rooms/:roomId/scenes/:id/publish {requestId} -> {ok:true} (GM)
- POST /api/rooms/:roomId/scenes/:id/tokens {name,characterId?,ownerId?,x?,y?,color?,size?,layer?,requestId} -> Token (GM)
- PATCH /api/rooms/:roomId/scenes/:id/tokens/:tokenId {x?,y?,ownerId?,characterId?,name?,size?,color?,layer?,version:number,requestId} -> Token; player owner move active public tokens only, GM all
- POST /api/rooms/:roomId/assets {dataUrl,visibility:'public'|'gm',requestId} -> {id:string,url:string} (GM, or portrait via character embedded data); content validated; no static public asset dir
- GET /api/rooms/:roomId/assets/:id -> authorized image bytes (GM all, player only assets referenced by active public scene)
- GET /api/rooms/:roomId/scenes/:id/export -> application/zip map; GM only
- POST /api/rooms/:roomId/maps/import -> application/octet-stream ZIP -> Scene (GM, always new scene and fresh refs)

## Socket.IO contract

connect auth token, emit 'subscribe' {roomId,incremental?:boolean} with optional acknowledgement {ok:true} or {error:string}. Always emit filtered 'state' RoomSnapshot on subscribe/reconnect. With incremental:true, persisted mutations emit 'state:patch' with id/revision/savedAt/activeSceneId and only changed array fields. This avoids repeating portrait bytes on every chat/token event. Without the opt-in, full 'state' remains supported. 'session:revoked' upon kick/logout. Use private connection membership; never broadcast unfiltered room state. State snapshots capped recent log e.g. 200. Socket purely receives snapshots; mutations REST so one permission path. REST bearer revocation immediate. Client reconnection subscribes anew. An owner can edit/export a pending character; approval is required for character chat and checks.

## Frontend (agent: frontend)

apps/character-builder at dev 5174, static base './' and no server requirement. apps/tabletop at dev 5173 API+Socket.IO proxy 127.0.0.1:3000; production server serves apps/tabletop/dist, optional /builder serves builder dist. CharacterEditor shared in packages/ui supports portrait, attributes dice/manual, skills budgets assistance, pools, equipment/notes, JSON import preview and export; builder localStorage autosave and import/export.

Korean responsive table app: setup/login, GM rooms/invite/public address guidance, player join (?invite=), recovery code, room map/chat/sheet, GM preparation panel scenes preview vs publish, object shape/text/image creation/edit/removal, grid, background upload, ZIP import preview & export, tokens assignment/drag, HP/SAN edit with confirmation, public and GM whispers, dice and checks. Show connection/save failures, disabled edits offline, handle 409 reload and input retention, fresh requestId each action, retain same requestId retry after failure. No placeholders for core functionality. Use SVG/native HTML interactive map for efficient small 2–6 player rooms (Canvas is a candidate in PLAN, not mandate).
