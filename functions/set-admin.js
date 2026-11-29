const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

async function main() {
  const args = process.argv.slice(2);
  const remove = args[0] === "--remove";
  const email = remove ? args[1] : args[0];
  if (!email || !email.includes("@")) {
    throw new Error("사용법: node set-admin.js <이메일> 또는 node set-admin.js --remove <이메일>");
  }
  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const user = await auth.getUserByEmail(email);
  const claims = { ...(user.customClaims || {}) };
  if (remove) delete claims.admin;
  else claims.admin = true;
  await auth.setCustomUserClaims(user.uid, Object.keys(claims).length ? claims : null);
  console.log(`${email} (${user.uid}) ${remove ? "관리자 권한을 해제했습니다." : "관리자 권한을 부여했습니다."}`);
  console.log("해당 계정은 로그아웃한 뒤 다시 로그인해야 권한이 새 토큰에 반영됩니다.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
