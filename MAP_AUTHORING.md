# AI로 편집 가능한 CoC 맵 만들기

이 저장소의 맵 형식은 `coc-map` 버전 1입니다. AI에는 장면 배치를 `manifest.json`으로 만들고, 필요한 PNG·JPEG·WebP와 함께 `<이름>.cocmap.zip`을 생성하도록 요청하세요. GM은 앱 상단의 **맵 파일 → 맵 불러오기**에서 ZIP을 선택하고 검토창에서 가져옵니다. 새 장면을 열어 배치를 확인한 뒤 **참가자에게 공개**를 누르면 플레이어 화면으로 전환됩니다.

## AI에 전달할 요청

```text
MAP_AUTHORING.md의 형식에 따라 편집 가능한 CoC 맵 1개를 만들어 줘.
장면 이름은 폐쇄된 수위 관측소, 크기는 1200×800, 격자는 50픽셀이야.
공개 레이어에는 입구, 당직실, 통로를 배치해. 숨은 점검구와 경비 토큰은 GM 전용으로 두고 단서는 gmNotes에 적어.
배경 없이 사각형·선·텍스트와 토큰으로 구성해. 선의 실제 끝점도 기록해.
UTF-8 manifest.json과 폐쇄된-수위-관측소.cocmap.zip을 만들고, 저장소의 encodeMapBundle과 decodeMapBundle로 검증해.
```

실제 작업에서는 장면 크기, 이동 경로, 공개할 지형, 숨길 단서, 첨부 이미지 목록을 바꿔 쓰세요. AI가 기존 맵을 수정할 때는 GM이 내려받은 `.cocmap.zip`에서 시작하면 기존 배치와 이미지를 읽어 반영할 수 있습니다.

## 파일과 좌표

| 위치 | 작성 규칙 |
| --- | --- |
| ZIP 루트 | UTF-8 `manifest.json` 하나와 `manifest.assets`에 등록한 이미지 파일을 넣습니다. |
| `format`, `schemaVersion` | 각각 `"coc-map"`, `1`을 사용합니다. |
| `scene` | `id`, `name`, `width`, `height`, `grid`, `backgroundAssetId`, `objects`, `tokens`, `version`을 아래 예시처럼 작성합니다. `gmNotes`는 선택 사항입니다. 새 장면의 `version`은 `1`로 둡니다. |
| `scene.defaultZoom` | 장면을 열 때의 배율입니다. 선택 항목이며 `0.05`–`4`입니다. 예를 들어 `0.75`는 75%이고, 생략하면 화면에 맞춥니다. |
| `scene.grid` | `enabled`, `size`(4–512), `color`를 지정합니다. 선택 항목 `snap`을 `false`로 두면 표시만 합니다. 격자를 숨기면 편집 시 스냅도 꺼집니다. |
| `assets` | 이미지 ID를 `{"path":"assets/파일명.png","mime":"image/png"}`에 연결합니다. 배경으로 쓰는 ID는 `backgroundAssetId`에, 이미지 오브젝트나 토큰에 쓰는 ID는 `assetId`에 넣습니다. 이미지가 없으면 `assets: {}`와 `backgroundAssetId: null`을 사용합니다. |

- 장면의 왼쪽 위가 `(0, 0)`입니다. `x`는 오른쪽, `y`는 아래로 증가합니다. 장면 크기는 가로·세로 1–20,000픽셀 범위로 지정하세요. 배경을 넣을 때는 이미지의 실제 픽셀 크기로 맞춥니다.
- 장면·오브젝트·토큰·이미지 ID에는 영문, 숫자, `_`, `-`를 사용하세요. 길이는 1–100자이며 `__proto__`, `constructor`, `prototype`은 예약되어 있습니다. 한 장면 안의 `objects`와 `tokens`에 중복 ID를 두면 가져오기가 실패합니다.
- 오브젝트의 `x`, `y`, `width`, `height`는 회전 전 경계 상자입니다. `rotation`은 상자 중심 기준의 시계 방향 각도이며 생성 시 `0` 이상 `360` 미만으로 작성하세요. `color`는 `#c9d3ae`처럼 6자리 HEX를 사용하고, 표시 문자가 없는 항목의 `text`는 `""`로 둡니다.
- 오브젝트는 배열 순서대로 그립니다. 뒤에 있는 오브젝트는 앞서 그린 것 위에 놓이고, 토큰은 오브젝트 위에 표시됩니다. 토큰의 `x`, `y`는 중심, `size`는 지름(1–1,000픽셀)입니다. 휴대용 토큰은 `characterId`와 `ownerId`를 `null`, `version`을 `1`로 작성하세요. 가져오면 새 장면과 새 ID를 받고 캐릭터 연결·조작자 배정은 대상 방에서 GM이 지정합니다.
- `layer: "public"`은 공개한 장면에서 참가자에게 보입니다. `layer: "gm"`은 GM만 볼 수 있으며 GM 화면에서는 자물쇠가 붙습니다. 숨길 단서는 `gmNotes`나 GM 전용 항목에 저장하세요. 배경·공개 오브젝트 이미지에 GM 전용 정보를 넣지 마세요. ZIP에는 양쪽 레이어와 GM 메모가 들어 있습니다.

### 오브젝트 유형

| `type` | 작성법 |
| --- | --- |
| `rect` | 양수인 `width`, `height`를 사용합니다. `opacity`를 `0`–`1`로 지정하면 채우기와 테두리에 함께 적용됩니다. |
| `line` | `points` 두 개에 시작점과 끝점의 절대 좌표를 적습니다. `x`, `y`는 두 점의 최솟값, `width`, `height`는 각 축의 차이입니다. 가로선은 높이 `0`, 세로선은 너비 `0`입니다. 두 점은 서로 달라야 합니다. |
| `path` | 같은 절대 좌표계에서 순서대로 `points`를 2–10,000개 넣고, 모든 점으로 경계 상자를 계산합니다. |
| `text` | `text`에 표시할 문자열을 넣고 줄바꿈은 `\n`을 사용합니다. `fontSize`(1–4,096)를 지정할 수 있으며 앱은 글자 크기와 줄 수에 맞게 상자를 조정합니다. |
| `image` | 양수인 `width`, `height`와 `assetId`를 지정합니다. 앱은 이미지 비율을 유지하면서 상자 안에 배치합니다. |

`strokeWidth`는 선택 항목이며 1–256입니다. 생략하면 선과 사각형은 기본 12를 사용합니다. 선과 사각형 테두리는 확대·축소해도 화면에서 굵기를 유지합니다. 맵 가장자리에서 배치가 잘리지 않도록 테두리와 회전 후 경계까지 여유를 두세요.

### 이미지와 용량

`assets/` 아래에 실제 PNG·JPEG·WebP 파일을 넣고 확장자와 MIME을 맞춥니다. 지원 MIME은 `image/png`, `image/jpeg`, `image/webp`입니다. 이미지 주소와 파일 경로는 ZIP 내부의 상대 경로를 사용하고 각 이미지에 고유한 경로를 부여합니다. 예를 들어 배경을 넣으려면 `assets`에 `"floor": {"path":"assets/floor.png","mime":"image/png"}`를 추가하고 `scene.backgroundAssetId`를 `"floor"`로 설정합니다.

- 단일 맵 ZIP은 25MiB, 압축 해제 합계는 50MiB까지입니다. `manifest.json`과 각 이미지는 각각 20MiB까지이며, 이미지 100개, 오브젝트 2,000개, 토큰 1,000개를 담을 수 있습니다.
- 장면 이름은 120자, 오브젝트 텍스트는 10,000자, GM 장면 메모는 50,000자까지 작성할 수 있습니다. 긴 표식은 지도가 읽히는 정도로 줄여 쓰세요.
- 한 번에 가져오는 전체 묶음은 장면 100개, ZIP 100MiB, 압축 해제 합계 250MiB까지입니다. 전체 묶음의 루트에 개별 `.cocmap.zip` 파일을 둡니다. `README.txt`를 추가할 수 있습니다.

## 최소 실행 예제

아래 내용을 `manifest.json`으로 저장합니다. 이미지 없이 그대로 가져올 수 있는 장면입니다.

```json
{
  "format": "coc-map",
  "schemaVersion": 1,
  "scene": {
    "id": "water-gauge-station",
    "name": "폐쇄된 수위 관측소",
    "width": 1200,
    "height": 800,
    "defaultZoom": 0.75,
    "grid": {"enabled": true, "size": 50, "color": "#737d70", "snap": true},
    "backgroundAssetId": null,
    "objects": [
      {"id":"station-floor","type":"rect","layer":"public","x":150,"y":150,"width":800,"height":450,"rotation":0,"color":"#475447","text":"","opacity":1,"strokeWidth":6},
      {"id":"watch-room","type":"rect","layer":"public","x":550,"y":200,"width":350,"height":220,"rotation":0,"color":"#6a7560","text":"","opacity":1,"strokeWidth":4},
      {"id":"south-wall","type":"line","layer":"public","x":150,"y":600,"width":350,"height":0,"rotation":0,"color":"#bdc6b5","text":"","strokeWidth":8,"points":[{"x":150,"y":600},{"x":500,"y":600}]},
      {"id":"entrance-label","type":"text","layer":"public","x":510,"y":610,"width":140,"height":44,"rotation":0,"color":"#e4e7d5","text":"입구","fontSize":28},
      {"id":"watch-label","type":"text","layer":"public","x":625,"y":225,"width":150,"height":44,"rotation":0,"color":"#e4e7d5","text":"당직실","fontSize":28},
      {"id":"corridor-label","type":"text","layer":"public","x":495,"y":495,"width":150,"height":44,"rotation":0,"color":"#e4e7d5","text":"통로","fontSize":28},
      {"id":"inspection-hatch","type":"rect","layer":"gm","x":745,"y":310,"width":90,"height":60,"rotation":0,"color":"#d8ab61","text":"","strokeWidth":4},
      {"id":"hidden-pipe","type":"path","layer":"gm","x":350,"y":340,"width":395,"height":115,"rotation":0,"color":"#d8ab61","text":"","strokeWidth":4,"points":[{"x":350,"y":455},{"x":525,"y":455},{"x":525,"y":340},{"x":745,"y":340}]}
    ],
    "tokens": [
      {"id":"guard","name":"순찰 담당자","x":705,"y":375,"size":54,"color":"#d8ab61","characterId":null,"ownerId":null,"layer":"gm","version":1}
    ],
    "gmNotes": "당직실 점검구 아래에서 침수 일지 원본을 찾을 수 있다.",
    "version": 1
  },
  "assets": {}
}
```

다음 예제를 프로젝트 루트의 `build-map.mjs`로 실행할 수 있습니다. 저장소 의존성을 설치한 Node.js 24 이상 환경에서 프로젝트의 맵 인코더와 디코더를 사용합니다. 매니페스트의 이미지 경로는 매니페스트 파일이 있는 폴더를 기준으로 읽습니다.

```js
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { decodeMapBundle, encodeMapBundle, readImageDimensions } from '@coc/map-format';

const [, , input = 'manifest.json', output = 'water-gauge-station.cocmap.zip'] = process.argv;
const manifestFile = resolve(input);
const folder = await realpath(dirname(manifestFile));
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
const assets = Object.create(null);

for (const [id, descriptor] of Object.entries(manifest.assets)) {
  const file = await realpath(resolve(folder, descriptor.path));
  const location = relative(folder, file);
  if (isAbsolute(location) || !location.startsWith('assets' + sep)) {
    throw new Error(`assets 폴더 안의 이미지 경로가 필요합니다 (${id}).`);
  }
  const bytes = await readFile(file);
  if (id === manifest.scene.backgroundAssetId) {
    const size = readImageDimensions(bytes, descriptor.mime);
    if (!size || size.width !== manifest.scene.width || size.height !== manifest.scene.height) {
      throw new Error('배경 이미지의 원본 크기와 장면 크기를 맞추세요.');
    }
  }
  assets[id] = bytes;
}

const zip = encodeMapBundle({ manifest, assets });
const { manifest: checked } = decodeMapBundle(zip);
await writeFile(output, zip, { flag: 'wx' });
console.log(`${checked.scene.name} 저장 완료 (${checked.scene.objects.length}개 오브젝트, ${checked.scene.tokens.length}개 토큰)`);
```

```powershell
node build-map.mjs manifest.json water-gauge-station.cocmap.zip
```

가져온 장면을 열어 원점과 격자, 두 레이어의 항목을 확인합니다. GM 지도에서 **GM 전용 레이어 표시**를 끄면 공개 항목만 남습니다. 맵 형식의 검증 규칙과 렌더링은 [맵 형식 코드](packages/map-format/src/index.ts)와 [지도 편집기](apps/tabletop/src/MapBoard.tsx)에서 확인할 수 있습니다.
