# 인수인계장

## 지금 상태 (2026-12-14, v12)
- GitHub Pages 에 그대로 올리는 정적 웹앱(index.html · style.css · app.js · sw.js · manifest.json). 빌드 도구·npm·CDN 없음.
- 데이터는 localStorage(`mymemo_data_v1`), 기기 간 동기화는 ntfy 릴레이 + Web Crypto 종단간 암호화.
- 사용법: `README.md`(전체), `docs/USER_GUIDE.md`(요약).

## 이번 변경 — 본문과 체크리스트 사이 구분선 복원
- 이전 버전(db98106)의 구분선 관련 코드만 복원했다. app.js의 createNoteCard가 체크리스트가 있을 때만 createBodyDivider를 호출한다. style.css에서 카드와 화면 크기에 따라 본문 높이를 제한한다.
- 메모별 높이는 localStorage의 `mymemo_body_height_v1:<메모 ID>`에 저장한다. 보드·위젯·PiP에서 공유하며 기기 간 동기화 대상에서는 제외한다. 수동 높이는 본문 입력 후에도 유지한다.
- node --check와 모의 DOM에서 드래그 저장, 취소 복구, 방향키와 Home·End 조작을 확인했다.
- 남은 확인 작업은 실제 브라우저와 iPad·휴대폰에서 터치 조작, 화면 회전, 새로고침 후 높이 유지, 위젯·PiP 간 반영을 점검하는 것이다. 이 환경에서는 실제 화면을 확인하지 못했다.

## 이전 변경: 체크리스트 순서 이동 · 하위 항목
- 데이터: 체크리스트 항목에 `indent`(0=상위, 1=하위) 필드 추가. 목록은 여전히 평평한 배열이고, 하위 항목은 바로 앞 상위 항목에 속한다. 첫 항목은 항상 0으로 맞춘다(`normalizeChecklistIndents`, `normalizeIncomingNote`). `indent` 가 없는 예전 데이터는 0으로 취급되므로 이전 데이터와 호환된다.
- 화면(app.js `createNoteCard`): 각 행에 `⠿` 손잡이(끌어서 이동, 포커스 후 ↑/↓), `↳`/`↰` 들여쓰기 버튼 추가. 하위 항목 행은 `.check-row.sub`(들여쓰기 + 왼쪽 안내선).
- 키보드: 할 일 칸에서 `Tab`/`Shift+Tab` 들여쓰기, `Alt+↑/↓` 이동, 하위 항목에서 `Enter` 는 하위 항목 추가, 빈 하위 항목 `Backspace` 는 바깥으로 빼기.
- 규칙: 상위 항목을 옮기면 하위 항목도 함께(묶음 단위), 하위 항목은 한 칸씩. 상위 항목 삭제 시 하위 항목은 상위로 승격.
- 함수(app.js): `getChecklistBlock`, `moveChecklistBlock`, `moveChecklistItem`, `setChecklistIndent`, `attachChecklistDrag`(Pointer Events, 터치는 CSS `touch-action: none`), `commitChecklist`. `addChecklistItem`·`removeChecklistItem` 은 위치(index) 대신 항목 id 를 받도록 바뀌었다.
- 버전: `APP_VERSION`(app.js)·`VERSION`(sw.js) 을 v11 → v12 로 올렸다(배포 시 캐시 갱신·새 버전 안내).

## 이전 변경(이어서): 함께 체크 · 접기/펼치기 (같은 v12에 포함)
- 함께 체크: 하위 항목이 딸린 상위 항목의 체크박스를 바꾸면 `setChecklistDone` 이 묶음 전체의 `done` 을 같은 값으로 바꾼다. 하위 항목 쪽 체크는 상위 항목에 영향을 주지 않는다(하위를 모두 체크해도 상위는 자동 체크되지 않음).
- 접기/펼치기: 상위 항목에 `collapsed: true` 필드. 하위 항목이 있는 상위 항목에만 남긴다(`normalizeChecklistIndents`). 접힌 묶음의 하위 행은 지우지 않고 `hidden` 으로 숨긴다(끌기 계산이 행↔항목 1:1 대응을 쓰기 때문). 상위 행에 `▾/▸` 버튼(`.check-fold`, 하위 항목이 없으면 자리만 차지)과 접혔을 때 `완료/전체` 표시(`.check-fold-count`).
- 접힌 묶음 규칙: 항목을 추가·이동·들여쓰기해 접힌 묶음 안으로 들어가면 `revealChecklistItem` 이 펼친다. 끌기에서는 숨은 행 사이 자리를 빼서 접힌 묶음 끝에만 놓인다. 접힌 상위 항목에서 `Enter` 는 묶음 다음에 새 상위 항목을 만든다.
- v12 는 아직 배포 전이므로 버전을 더 올리지 않았다.

## 남은 일 / 아이디어
- 하위 항목을 모두 체크하면 상위 항목도 자동 체크(지금은 상위 → 하위 한 방향만).
- 두 단계 이상 중첩.
- 다른 포스트잇으로 항목을 끌어 옮기기.

## 확인하지 못한 것
- 이 작업 환경에서는 브라우저·node 실행이 허용되지 않아 **실제 화면 동작(끌기·터치·PiP 창 안 끌기)과 문법 검사(node --check)를 돌려 보지 못했다.** 코드를 눈으로 검토만 했다. 배포 전에 데스크톱 Chrome, iPad Safari, 휴대폰에서 끌기·들여쓰기·함께 체크·접기·동기화를 한 번씩 확인할 것.
- 접힌 묶음이 있는 목록에서 끌어 옮기기(숨은 행 위치 대체 계산)는 실제 화면에서 확인하지 못했다.
- v11 이하 기기와 동기화하면 그쪽에서 편집할 때 `indent` 가 빠진다(그 기기가 새로고침해 v12 가 되면 해결).
- 위젯 화면의 체크리스트 칸이 스크롤되는 상태에서 끌면 놓을 자리 계산이 스크롤만큼 어긋날 수 있다(끄는 시작 시점의 위치로 계산).
