const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onValueWritten } = require("firebase-functions/v2/database");
const { initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { getAuth } = require("firebase-admin/auth");
const { Chess } = require("chess.js");

initializeApp();
const db = getDatabase();
const REGION = "us-central1";

async function requireAuth(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "로그인이 필요합니다.");
  const uid = request.auth.uid;
  const ban = await db.ref("userBans/" + uid).once("value");
  if (ban.exists()) throw new HttpsError("permission-denied", "운영 정책 위반으로 계정이 정지되었습니다. 운영진에게 문의하세요.");
  return uid;
}

async function requireAdmin(request) {
  const uid = await requireAuth(request);
  if (request.auth.token.admin !== true) throw new HttpsError("permission-denied", "관리자 권한이 필요합니다.");
  return uid;
}

async function writeAdminAudit(adminUid, action, targetUid, details) {
  await db.ref("adminAuditLog").push({ adminUid, action, targetUid: targetUid || null, details: details || "", createdAt: Date.now() });
}

function safeString(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function publicProfile(profile) {
  return {
    username: profile.username,
    rating: profile.rating || 1000,
    games: profile.games || 0,
    wins: profile.wins || 0,
    draws: profile.draws || 0,
    losses: profile.losses || 0,
    createdAt: profile.createdAt || Date.now()
  };
}

exports.registerRankedProfile = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const username = String(request.data?.username || "").trim();
  if (!/^[\p{L}\p{N}_-]{3,16}$/u.test(username)) {
    throw new HttpsError("invalid-argument", "닉네임은 한글·영문·숫자·밑줄·하이픈으로 3~16자여야 합니다.");
  }
  const key = username.toLocaleLowerCase("ko-KR");
  const privateRef = db.ref("rankedPrivateProfiles/" + uid);
  const snap = await privateRef.once("value");
  let profile = snap.val();
  if (profile && profile.usernameKey !== key) {
    throw new HttpsError("failed-precondition", "이미 등록된 닉네임이 있습니다.");
  }
  const nameRef = db.ref("rankedUsernames/" + key);
  const reserve = await nameRef.transaction(current => current == null || current === uid ? uid : undefined, undefined, false);
  if (!reserve.committed) throw new HttpsError("already-exists", "이미 사용 중인 닉네임입니다.");

  if (profile) {
  } else {
    profile = {
      uid,
      username,
      usernameKey: key,
      rating: 1000,
      games: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      createdAt: Date.now(),
      appliedMatches: {}
    };
    await privateRef.set(profile);
  }
  await db.ref("rankedProfiles/" + uid).set(publicProfile(profile));
  return { profile: publicProfile(profile) };
});

exports.joinRankedQueue = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const profileSnap = await db.ref("rankedPrivateProfiles/" + uid).once("value");
  const profile = profileSnap.val();
  if (!profile) throw new HttpsError("failed-precondition", "먼저 닉네임을 등록하세요.");

  const queueRef = db.ref("rankedQueue");
  const previousTicket = (await queueRef.child(uid).once("value")).val();
  if (previousTicket && previousTicket.status === "matched" && previousTicket.matchId) {
    const previousMatch = (await db.ref("rankedMatches/" + previousTicket.matchId).once("value")).val();
    if (previousMatch && (previousMatch.status === "playing" || previousMatch.status === "finishing")) {
      return { status: "matched", matchId: previousTicket.matchId };
    }
    await queueRef.child(uid).remove();
  }
  const matchId = db.ref("rankedMatches").push().key;
  const now = Date.now();
  const whiteFirst = Math.random() < 0.5;
  let failure = "";

  const tx = await queueRef.transaction(current => {
    const queue = { ...(current || {}) };
    failure = "";
    const own = queue[uid];
    if (own && own.status === "matched" && own.matchData) return;
    if (own && own.status === "waiting" && now - (own.joinedAt || now) < 300000) {
      // Keep the existing ticket and continue matching it.
    } else {
      queue[uid] = { uid, username: profile.username, rating: profile.rating || 1000, status: "waiting", joinedAt: now };
    }

    for (const [id, ticket] of Object.entries(queue)) {
      if (id !== uid && ticket && ticket.status === "waiting" && now - (ticket.joinedAt || 0) > 300000) delete queue[id];
    }

    const mine = queue[uid];
    if (!mine || mine.status !== "waiting") return;
    const waitSeconds = Math.max(0, Math.floor((now - (mine.joinedAt || now)) / 1000));
    const range = Math.min(1000, 150 + Math.floor(waitSeconds / 10) * 50);
    const candidates = Object.values(queue)
      .filter(t => t && t.uid !== uid && t.status === "waiting" && now - (t.joinedAt || 0) <= 300000 && Math.abs((t.rating || 1000) - (mine.rating || 1000)) <= range)
      .sort((a, b) => Math.abs((a.rating || 1000) - (mine.rating || 1000)) - Math.abs((b.rating || 1000) - (mine.rating || 1000)) || (a.joinedAt || 0) - (b.joinedAt || 0));
    if (!candidates.length) return queue;

    const opponent = candidates[0];
    const white = whiteFirst ? mine : opponent;
    const black = whiteFirst ? opponent : mine;
    const matchData = {
      matchId,
      status: "playing",
      whiteUid: white.uid,
      blackUid: black.uid,
      players: {
        white: { uid: white.uid, username: white.username, rating: white.rating || 1000 },
        black: { uid: black.uid, username: black.username, rating: black.rating || 1000 }
      },
      fen: new Chess().fen(),
      pgn: "",
      turn: "w",
      moveCount: 0,
      lastMove: null,
      createdAt: now
    };
    queue[white.uid] = { uid: white.uid, status: "matched", matchId, color: "white", opponentUid: black.uid, matchData };
    queue[black.uid] = { uid: black.uid, status: "matched", matchId, color: "black", opponentUid: white.uid, matchData };
    return queue;
  }, undefined, false);

  const ownTicket = (tx.snapshot.val() || {})[uid];
  if (!ownTicket) throw new HttpsError("internal", "매칭 대기열 등록에 실패했습니다.");
  if (ownTicket.status === "matched" && ownTicket.matchId && ownTicket.matchData) {
    const matchRef = db.ref("rankedMatches/" + ownTicket.matchId);
    await matchRef.transaction(existing => existing || ownTicket.matchData, undefined, false);
    return { status: "matched", matchId: ownTicket.matchId };
  }
  return { status: "waiting" };
});

exports.leaveRankedQueue = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const ticketRef = db.ref("rankedQueue/" + uid);
  const result = await ticketRef.transaction(ticket => ticket && ticket.status === "waiting" ? null : ticket, undefined, false);
  const ticket = result.snapshot.val();
  return { cancelled: !ticket, matched: !!(ticket && ticket.status === "matched"), matchId: ticket?.matchId || null };
});

exports.submitRankedMove = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const matchId = String(request.data?.matchId || "");
  const move = request.data?.move || {};
  if (!/^[A-Za-z0-9_-]{5,100}$/.test(matchId)) throw new HttpsError("invalid-argument", "잘못된 경기 ID입니다.");
  if (!/^[a-h][1-8]$/.test(move.from || "") || !/^[a-h][1-8]$/.test(move.to || "") || (move.promotion && !["q", "r", "b", "n"].includes(move.promotion))) {
    throw new HttpsError("invalid-argument", "잘못된 이동 정보입니다.");
  }
  const ref = db.ref("rankedMatches/" + matchId);
  let failure = "";
  const tx = await ref.transaction(match => {
    failure = "";
    if (!match || match.status !== "playing") { failure = "진행 중인 경기가 아닙니다."; return; }
    if (uid !== match.whiteUid && uid !== match.blackUid) { failure = "이 경기의 참가자가 아닙니다."; return; }
    let chess;
    try { chess = new Chess(match.fen); } catch { failure = "서버의 경기 상태가 올바르지 않습니다."; return; }
    const expected = chess.turn() === "w" ? match.whiteUid : match.blackUid;
    if (expected !== uid) { failure = "상대방 차례입니다."; return; }
    let played;
    try { played = chess.move({ from: move.from, to: move.to, promotion: move.promotion }); } catch { played = null; }
    if (!played) { failure = "규칙에 맞지 않는 이동입니다."; return; }
    const next = {
      ...match,
      fen: chess.fen(),
      pgn: chess.pgn(),
      turn: chess.turn(),
      moveCount: (match.moveCount || 0) + 1,
      lastMove: { from: played.from, to: played.to, san: played.san },
      updatedAt: Date.now()
    };
    if (chess.isGameOver()) {
      next.status = "finishing";
      next.result = chess.isCheckmate() ? (chess.turn() === "w" ? "black" : "white") : "draw";
      next.finishReason = chess.isCheckmate() ? "checkmate" : "draw";
      next.finishedAt = Date.now();
    }
    return next;
  }, undefined, false);
  if (!tx.committed) throw new HttpsError("failed-precondition", failure || "이동을 저장하지 못했습니다.");
  return { match: tx.snapshot.val() };
});

exports.resignRankedMatch = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const matchId = String(request.data?.matchId || "");
  if (!/^[A-Za-z0-9_-]{5,100}$/.test(matchId)) throw new HttpsError("invalid-argument", "잘못된 경기 ID입니다.");
  const ref = db.ref("rankedMatches/" + matchId);
  let failure = "";
  const tx = await ref.transaction(match => {
    failure = "";
    if (!match || match.status !== "playing") { failure = "이미 종료된 경기입니다."; return; }
    if (uid !== match.whiteUid && uid !== match.blackUid) { failure = "이 경기의 참가자가 아닙니다."; return; }
    match = { ...match, status: "finishing", result: uid === match.whiteUid ? "black" : "white", finishReason: "resignation", finishedAt: Date.now() };
    return match;
  }, undefined, false);
  if (!tx.committed) throw new HttpsError("failed-precondition", failure || "기권을 처리하지 못했습니다.");
  return { ok: true };
});

async function applyPlayerResult(uid, matchId, score, delta) {
  const ref = db.ref("rankedPrivateProfiles/" + uid);
  const tx = await ref.transaction(profile => {
    if (!profile) return;
    const applied = profile.appliedMatches || {};
    if (applied[matchId]) return profile;
    const next = { ...profile, appliedMatches: { ...applied, [matchId]: true } };
    next.rating = Math.max(0, (profile.rating || 1000) + delta);
    next.games = (profile.games || 0) + 1;
    if (score === 1) next.wins = (profile.wins || 0) + 1;
    else if (score === 0) next.losses = (profile.losses || 0) + 1;
    else next.draws = (profile.draws || 0) + 1;
    return next;
  }, undefined, false);
  const profile = tx.snapshot.val();
  if (!profile) throw new Error("랭크 프로필이 없습니다: " + uid);
  await db.ref("rankedProfiles/" + uid).set(publicProfile(profile));
}

exports.getMyModerationInfo = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const [announcementsSnap, warningsSnap] = await Promise.all([
    db.ref("announcements").orderByChild("createdAt").limitToLast(30).once("value"),
    db.ref("userWarnings/" + uid).orderByChild("createdAt").limitToLast(30).once("value")
  ]);
  const toList = snap => {
    const list = [];
    snap.forEach(child => list.push({ ...(child.val() || {}), announcementId: child.key, warningId: child.key }));
    return list.reverse();
  };
  return { announcements: toList(announcementsSnap), warnings: toList(warningsSnap) };
});

exports.createUserReport = onCall({ region: REGION }, async request => {
  const uid = await requireAuth(request);
  const targetUsername = safeString(request.data?.targetUsername, 16);
  const category = safeString(request.data?.category, 32);
  const details = safeString(request.data?.details, 1000);
  const allowed = ["cheating", "abuse", "inappropriateName", "other"];
  if (!targetUsername || !details || !allowed.includes(category)) {
    throw new HttpsError("invalid-argument", "신고 대상, 유형, 상세 내용을 확인해 주세요.");
  }
  const targetSnap = await db.ref("rankedProfiles").orderByChild("username").equalTo(targetUsername).limitToFirst(1).once("value");
  let targetUid = null;
  let targetProfile = null;
  targetSnap.forEach(child => { targetUid = child.key; targetProfile = child.val(); });
  if (!targetUid || !targetProfile) throw new HttpsError("not-found", "해당 닉네임의 사용자를 찾을 수 없습니다.");
  if (targetUid === uid) throw new HttpsError("invalid-argument", "자기 자신은 신고할 수 없습니다.");
  const reporterProfile = (await db.ref("rankedProfiles/" + uid).once("value")).val();
  if (!reporterProfile) throw new HttpsError("failed-precondition", "먼저 닉네임을 등록해 주세요.");
  const cooldownRef = db.ref("reportCooldowns/" + uid);
  const now = Date.now();
  let limited = false;
  const cooldownTx = await cooldownRef.transaction(current => {
    if (current && now - (current.createdAt || 0) < 600000) { limited = true; return; }
    return { targetUid, createdAt: now };
  }, undefined, false);
  if (!cooldownTx.committed || limited) throw new HttpsError("resource-exhausted", "신고는 10분에 한 번만 제출할 수 있습니다.");
  const ref = db.ref("userReports").push();
  await ref.set({
    reportId: ref.key,
    reporterUid: uid,
    reporterUsername: reporterProfile.username,
    targetUid,
    targetUsername: targetProfile.username,
    category,
    details,
    status: "open",
    createdAt: now
  });
  return { ok: true, reportId: ref.key };
});

exports.adminGetDashboard = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const [reportsSnap, announcementsSnap] = await Promise.all([
    db.ref("userReports").orderByChild("createdAt").limitToLast(100).once("value"),
    db.ref("announcements").orderByChild("createdAt").limitToLast(50).once("value")
  ]);
  const collect = snap => {
    const list = [];
    snap.forEach(child => list.push({ ...(child.val() || {}), [child.val()?.reportId ? "reportId" : "announcementId"]: child.key }));
    return list.reverse();
  };
  await writeAdminAudit(adminUid, "dashboard_view", null, "운영 대시보드 조회");
  return { reports: collect(reportsSnap), announcements: collect(announcementsSnap) };
});

exports.adminSearchUser = onCall({ region: REGION }, async request => {
  await requireAdmin(request);
  const query = safeString(request.data?.query, 100);
  if (!query) throw new HttpsError("invalid-argument", "검색어를 입력하세요.");
  let uid = null;
  let profile = null;
  if (query.length >= 20 && !query.includes(" ")) {
    const snap = await db.ref("rankedProfiles/" + query).once("value");
    if (snap.exists()) { uid = snap.key; profile = snap.val(); }
  }
  if (!profile) {
    const snap = await db.ref("rankedProfiles").orderByChild("username").equalTo(query).limitToFirst(1).once("value");
    snap.forEach(child => { uid = child.key; profile = child.val(); });
  }
  if (!profile) return { user: null };
  const banSnap = await db.ref("userBans/" + uid).once("value");
  return { user: {
    uid,
    username: profile.username,
    rating: profile.rating || 1000,
    games: profile.games || 0,
    wins: profile.wins || 0,
    draws: profile.draws || 0,
    losses: profile.losses || 0,
    banned: banSnap.exists(),
    ban: banSnap.val() || null
  } };
});

exports.adminCreateAnnouncement = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const title = safeString(request.data?.title, 80);
  const body = safeString(request.data?.body, 2000);
  if (!title || !body) throw new HttpsError("invalid-argument", "공지 제목과 내용을 입력하세요.");
  const ref = db.ref("announcements").push();
  await ref.set({ announcementId: ref.key, title, body, createdAt: Date.now(), createdBy: adminUid });
  await writeAdminAudit(adminUid, "announcement_create", ref.key, title);
  return { ok: true, announcementId: ref.key };
});

exports.adminDeleteAnnouncement = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const announcementId = safeString(request.data?.announcementId, 100);
  if (!/^[A-Za-z0-9_-]{5,100}$/.test(announcementId)) throw new HttpsError("invalid-argument", "잘못된 공지 ID입니다.");
  await db.ref("announcements/" + announcementId).remove();
  await writeAdminAudit(adminUid, "announcement_delete", announcementId, "공지 삭제");
  return { ok: true };
});

exports.adminWarnUser = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const targetUid = safeString(request.data?.targetUid, 128);
  const reason = safeString(request.data?.reason, 500);
  if (!targetUid || !reason) throw new HttpsError("invalid-argument", "대상 UID와 경고 사유를 입력하세요.");
  if (targetUid === adminUid) throw new HttpsError("invalid-argument", "자기 자신에게 경고를 보낼 수 없습니다.");
  try { await getAuth().getUser(targetUid); } catch { throw new HttpsError("not-found", "대상 계정을 찾을 수 없습니다."); }
  const ref = db.ref("userWarnings/" + targetUid).push();
  await ref.set({ warningId: ref.key, reason, createdAt: Date.now(), createdBy: adminUid });
  await writeAdminAudit(adminUid, "user_warning", targetUid, reason);
  return { ok: true, warningId: ref.key };
});

exports.adminBanUser = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const targetUid = safeString(request.data?.targetUid, 128);
  const reason = safeString(request.data?.reason, 500);
  if (!targetUid || !reason) throw new HttpsError("invalid-argument", "대상 UID와 정지 사유를 입력하세요.");
  if (targetUid === adminUid) throw new HttpsError("invalid-argument", "자기 자신의 계정을 정지할 수 없습니다.");
  let target;
  try { target = await getAuth().getUser(targetUid); } catch { throw new HttpsError("not-found", "대상 계정을 찾을 수 없습니다."); }
  if (target.customClaims?.admin === true) throw new HttpsError("failed-precondition", "다른 관리자 계정은 이 메뉴에서 정지할 수 없습니다.");
  const banRecord = { uid: targetUid, username: (await db.ref("rankedProfiles/" + targetUid + "/username").once("value")).val() || "", reason, createdAt: Date.now(), createdBy: adminUid };
  await db.ref("userBans/" + targetUid).set(banRecord);
  try {
    await getAuth().updateUser(targetUid, { disabled: true });
    await getAuth().revokeRefreshTokens(targetUid);
  } catch (error) {
    await db.ref("userBans/" + targetUid).remove();
    throw new HttpsError("internal", "계정 정지에 실패했습니다: " + error.message);
  }
  await db.ref("rankedQueue/" + targetUid).remove();
  await writeAdminAudit(adminUid, "user_ban", targetUid, reason);
  return { ok: true, wasDisabled: target.disabled };
});

exports.adminUnbanUser = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const targetUid = safeString(request.data?.targetUid, 128);
  if (!targetUid) throw new HttpsError("invalid-argument", "대상 UID를 입력하세요.");
  try { await getAuth().updateUser(targetUid, { disabled: false }); }
  catch (error) { throw new HttpsError("not-found", "계정을 찾을 수 없습니다: " + error.message); }
  await db.ref("userBans/" + targetUid).remove();
  await writeAdminAudit(adminUid, "user_unban", targetUid, "계정 정지 해제");
  return { ok: true };
});

exports.adminResolveReport = onCall({ region: REGION }, async request => {
  const adminUid = await requireAdmin(request);
  const reportId = safeString(request.data?.reportId, 100);
  const status = safeString(request.data?.status, 20);
  if (!/^[A-Za-z0-9_-]{5,100}$/.test(reportId) || !["resolved", "dismissed"].includes(status)) {
    throw new HttpsError("invalid-argument", "신고 ID 또는 처리 상태가 올바르지 않습니다.");
  }
  const ref = db.ref("userReports/" + reportId);
  const tx = await ref.transaction(report => {
    if (!report || report.status !== "open") return;
    return { ...report, status, resolvedAt: Date.now(), resolvedBy: adminUid };
  }, undefined, false);
  if (!tx.committed) throw new HttpsError("failed-precondition", "이미 처리했거나 존재하지 않는 신고입니다.");
  await writeAdminAudit(adminUid, "report_" + status, reportId, "신고 처리");
  return { ok: true };
});

exports.applyRankedResult = onValueWritten({ ref: "/rankedMatches/{matchId}", region: REGION, retry: true }, async event => {
  const before = event.data.before.val();
  const match = event.data.after.val();
  if (!match || match.status !== "finishing" || (before && before.status === "finishing")) return;
  const white = match.players.white;
  const black = match.players.black;
  const whiteScore = match.result === "white" ? 1 : match.result === "black" ? 0 : 0.5;
  const expectedWhite = 1 / (1 + Math.pow(10, ((black.rating || 1000) - (white.rating || 1000)) / 400));
  const whiteDelta = Math.round(32 * (whiteScore - expectedWhite));
  await Promise.all([
    applyPlayerResult(match.whiteUid, match.matchId, whiteScore, whiteDelta),
    applyPlayerResult(match.blackUid, match.matchId, 1 - whiteScore, -whiteDelta)
  ]);
  await db.ref("rankedMatches/" + match.matchId).update({
    status: "finished",
    ratingApplied: true,
    ratingDelta: { white: whiteDelta, black: -whiteDelta },
    finishedAt: Date.now()
  });
  await Promise.all([
    db.ref("rankedQueue/" + match.whiteUid).remove(),
    db.ref("rankedQueue/" + match.blackUid).remove()
  ]);
});
