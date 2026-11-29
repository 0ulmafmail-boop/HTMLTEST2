# CHESS 계정 · 랭크전 · 운영자 시스템

## 포함 파일
- `public/index.html`: 싱글 플레이, 친구 대전, 계정, 랭크전, 공지/경고, 신고 화면, 관리자 대시보드
- `functions/index.js`: 랭크전 서버 처리와 운영자/신고/제재 API
- `functions/set-admin.js`: 서버에서만 실행하는 관리자 권한 부여/해제 도구
- `database.rules.json`: 사용자별 읽기 권한과 관리자 데이터 보호 규칙

## Firebase 사전 설정
1. Firebase Authentication에서 이메일/비밀번호 로그인을 활성화합니다.
2. Realtime Database를 생성합니다.
3. `public/index.html`의 `firebaseConfig`에 본인 Firebase 웹 앱 설정을 입력합니다.
4. Cloud Functions 배포에는 Blaze 요금제와 사용량 과금 설정이 필요합니다. 배포 전 비용과 예산 알림을 확인하세요.
5. Node.js 22 환경에서 아래 배포 명령을 실행합니다.

```powershell
npm install -g firebase-tools
firebase login
firebase use --add
cd functions
npm install
cd ..
firebase deploy --only database,functions,hosting
```

## 최초 관리자 지정 (반드시 서버/관리 PC에서만 실행)
관리자 권한은 HTML 안의 암호나 데이터베이스 값을 통해 부여하지 않습니다. Firebase Admin SDK가 만든 `admin: true` 커스텀 클레임으로 확인합니다. 클레임을 부여할 수 있는 관리자용 서비스 계정 키는 웹 폴더에 넣거나 다른 사람에게 공유하지 마세요.

1. Firebase Console → 프로젝트 설정 → 서비스 계정에서 Admin SDK 키를 발급하고, 관리자 PC의 안전한 위치에 저장합니다.
2. PowerShell에서 해당 키 파일 경로를 지정합니다. 경로는 예시이므로 실제 파일 경로로 바꿉니다.

```powershell
$env:GOOGLE_APPLICATION_CREDENTIALS="C:\secureirebase-admin-key.json"
cd functions
npm install
node set-admin.js admin@example.com
```

3. `admin@example.com`을 실제 관리자 계정 이메일로 바꿉니다.
4. 해당 계정에서 로그아웃한 뒤 다시 로그인합니다. 새 토큰에 권한이 반영되면 메인 메뉴에 `어드민 메뉴`가 표시됩니다.
5. 권한을 회수하려면 다음 명령을 사용합니다.

```powershell
node set-admin.js --remove admin@example.com
```

서비스 계정 JSON은 비밀번호와 같은 비밀 정보입니다. `public` 폴더나 프로젝트 ZIP에 복사하지 말고, 채팅/메신저에 올리지 마세요.

## 운영자 기능
- 공지 등록 및 삭제
- 닉네임 또는 UID로 사용자 검색
- 특정 계정에 경고 전달 (사용자 화면의 `공지 / 내 경고`에서 확인)
- 계정 정지 및 정지 해제 (Firebase Authentication 계정 비활성화와 서버 차단 기록을 함께 적용)
- 신고 접수함 조회, 처리 완료, 기각
- 운영자 조치 기록을 `adminAuditLog`에 기록

## 일반 사용자 기능
- 정확한 닉네임으로 사용자 신고
- 신고 유형: 부정행위, 욕설/괴롭힘, 부적절한 닉네임, 기타
- 신고는 10분에 한 번만 제출 가능
- 공지와 본인에게 전달된 경고 확인

## 보안
- 관리 메뉴의 표시 여부는 UI 편의용일 뿐이며, 모든 관리자 작업은 Cloud Functions에서 `admin` 커스텀 클레임을 다시 확인합니다.
- 관리자 클레임은 Firebase Admin SDK로만 설정합니다. 브라우저에서 관리자 여부를 직접 저장하지 않습니다.
- 공지, 신고, 경고, 밴, 감사 로그는 클라이언트의 직접 쓰기를 모두 차단했습니다. 신고/관리자 작업은 인증된 Callable Functions를 통해서만 처리됩니다.
- 정지된 사용자는 서버 함수와 Realtime Database 규칙에서 차단되며, Firebase Authentication 계정도 비활성화됩니다.
- 현재 밴 기능은 운영자가 해제할 때까지 유지되는 정지입니다. 자동 만료형 밴은 포함하지 않았습니다.

## 테스트 권장 순서
1. 일반 계정 두 개와 관리자 계정 하나를 만듭니다.
2. `set-admin.js`로 관리자 권한을 부여한 뒤 관리자 계정에서 다시 로그인합니다.
3. 관리자로 로그인해 공지를 게시하고 다른 계정의 `공지 / 내 경고`에서 보이는지 확인합니다.
4. 다른 계정에서 사용자 신고를 제출하고 관리자 신고함에 표시되는지 확인합니다.
5. 테스트 계정에 경고를 보내고, 밴/밴 해제 동작을 확인합니다.

Firebase 프로젝트에 실제 배포한 뒤에만 두 기기 간 인증/DB 동작을 최종 검증할 수 있습니다.
