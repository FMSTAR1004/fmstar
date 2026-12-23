// 엘로보드 직접 수집 북마크릿
// 엘로보드 페이지에서 실행하면 최근 3일치(기본) 또는 7일치(6개 갈래)를 이 기기에서 읽어
// Cloudflare Worker 저장소(KV)에 올린다. 패널은 그 저장본을 보여준다.
// 파서 로직은 worker-cron.js와 동일하다.
(async () => {
const KINDS = {
  sponsor: null, // 기본 탭(스폰)은 kind 파라미터 없음
  team: "team",
  univ: "war",
  bo5: "jungjang",
  bo7: "kkeutjang",
  bo9: "myeolmang",
};

function kstToday() {
  // 서버 시간대와 무관하게 한국 날짜 기준
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function addDays(iso, delta) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function cellText(html) {
  return decodeEntities(
    html
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]*>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

// 목록 HTML에서 경기 행만 뽑는다.
// 열 순서: 펼치기 | 날짜 | 갈래·판수 | 선수 | 스코어 | 선수 | 맵 | Elo | 입력자 | 신고
// 날짜 셀 위치를 기준으로 상대 오프셋을 써서 열이 조금 바뀌어도 버틴다.
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 펼침 패널 텍스트에서 세트별 결과를 뽑는다.
// 표시 형식: "1세트 마리골드 김세주 승 헤요이 패 2세트 어센션 김세주 패 헤요이 승 ..."
function parseSets(text, player1, player2) {
  const re = new RegExp(
    "(\\d+)\\s*세트\\s+(.+?)\\s+" +
      escapeRegExp(player1) + "\\s+(승|패)\\s+" +
      escapeRegExp(player2) + "\\s+(승|패)",
    "g"
  );
  const sets = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    sets.push({
      set: Number(m[1]),
      map: m[2].trim(),
      winner: m[3] === "승" ? player1 : player2,
    });
  }
  return sets.sort((a, b) => a.set - b.set);
}

// 페이지 안 데이터(RSC payload)의 duels 배열을 읽는다.
// 세트별 승자·맵까지 들어있어 표를 읽는 것보다 정확하다.
// duels 배열이 두 개면 앞은 승인 대기, 뒤가 등록된 전적이다.
function parseDuels(html) {
  let payload = "";
  const chunkRe = /self\.__next_f\.push\(\[1,("(?:\\.|[^"\\])*")\]\)/g;
  let chunk;
  while ((chunk = chunkRe.exec(html)) !== null) {
    try {
      payload += JSON.parse(chunk[1]);
    } catch (e) {
      /* 조각 하나가 깨져도 나머지는 쓴다 */
    }
  }
  if (!payload) payload = html.replace(/\\"/g, '"');

  const arrays = [];
  let idx = 0;
  while (true) {
    const start = payload.indexOf('"duels":[', idx);
    if (start < 0) break;
    const arrStart = start + '"duels":'.length;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = arrStart; i < payload.length; i++) {
      const ch = payload[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    try {
      arrays.push(JSON.parse(payload.slice(arrStart, end + 1)));
    } catch (e) {
      /* 다음 배열로 */
    }
    idx = end + 1;
  }
  if (!arrays.length) return null;
  const duels = arrays[arrays.length - 1];
  if (!Array.isArray(duels) || !duels.length) return null;

  return duels
    .filter((d) => d && d.day && d.a && d.b && Array.isArray(d.score))
    .map((d) => {
      const context = String(d.context || "");
      const mapsText = d.maps ? String(d.maps).trim() : "";
      const gamesOnly = /^\d+\s*경기$/.test(mapsText);
      return {
        date: d.day,
        kind: context.split(" · ")[0] || "",
        title: context.split(" · ").slice(1).join(" · "),
        format: d.fmt || (gamesOnly ? mapsText : ""),
        player1: d.a,
        score1: Number(d.score[0]) || 0,
        score2: Number(d.score[1]) || 0,
        player2: d.b,
        maps: mapsText && !gamesOnly
          ? mapsText.split(",").map((m) => m.trim()).filter(Boolean)
          : [],
        href: d.href || "",
        sets: (Array.isArray(d.sets) ? d.sets : []).map((s, i) => {
          const labelMatch = String(s.label || "").match(/(\d+)\s*세트/);
          return {
            set: labelMatch ? Number(labelMatch[1]) : i + 1,
            map: s.map_name || "",
            winner: s.winner || "",
            loser: s.loser || "",
            label: s.label && s.label !== "$undefined" ? s.label : "",
          };
        }),
      };
    });
}

// 대학대전·팀리그 상세 페이지의 경기별 결과(선수·맵·승패)를 읽는다.
function parseDetailGames(html) {
  const games = [];
  let setNo = 1;
  const tokenRe = /(\d+)(?:<!-- -->)?\s*세트|<li>([\s\S]*?)<\/li>/g;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[1]) {
      setNo = Number(m[1]);
      continue;
    }
    const li = m[2];
    if (!li.includes("gmapName")) continue;
    const mapMatch = li.match(/gmapName">([^<]+)</);
    const names = [...li.matchAll(/__nm">([^<]+)</g)].map((x) => x[1].trim());
    const results = [...li.matchAll(/__wres[WL]">([^<]+)</g)].map((x) => x[1].trim());
    const noMatch = li.match(/__gno">(\d+)</);
    if (!mapMatch || names.length < 2) continue;
    const winner = results[0] === "승" ? names[0] : results[1] === "승" ? names[1] : "";
    const loser = winner === names[0] ? names[1] : names[0];
    games.push({
      set: setNo,
      game: noMatch ? Number(noMatch[1]) : games.length + 1,
      map: mapMatch[1].trim(),
      player1: names[0],
      player2: names[1],
      winner,
      loser,
      label: setNo + "세트 " + (noMatch ? noMatch[1] : games.length + 1) + "경기",
    });
  }
  return games;
}

function parseMatches(html) {
  const duels = parseDuels(html);
  if (duels && duels.length) return duels;
  // 아래는 데이터 형식이 바뀔 때를 대비한 표 읽기 방식이다.
  // "승인 대기" 표는 "등록된 전적" 표보다 위에 있으므로 그 뒤만 본다.
  const marker = html.indexOf("등록된 전적");
  const scope = marker >= 0 ? html.slice(marker) : html;

  const rows = scope.match(/<tr[\s>][\s\S]*?<\/tr>/gi) || [];
  const out = [];

  for (const row of rows) {
    const cells = (row.match(/<t[dh][\s>][\s\S]*?<\/t[dh]>/gi) || []).map(cellText);
    const dateIdx = cells.findIndex((c) => /^\d{4}\.\d{2}\.\d{2}$/.test(c));
    if (dateIdx < 0) {
      // 경기 행이 아니면, 직전 경기의 세트 펼침 패널일 수 있다.
      const last = out[out.length - 1];
      if (last && /세트/.test(row)) {
        const sets = parseSets(cellText(row), last.player1, last.player2);
        for (const s of sets) {
          if (!last.sets.some((x) => x.set === s.set)) last.sets.push(s);
        }
        last.sets.sort((a, b) => a.set - b.set);
      }
      continue;
    }

    const date = cells[dateIdx].replace(/\./g, "-");
    const kindCell = cells[dateIdx + 1] || "";
    const player1 = cells[dateIdx + 2] || "";
    const scoreCell = cells[dateIdx + 3] || "";
    const player2 = cells[dateIdx + 4] || "";
    const mapCell = cells[dateIdx + 5] || "";

    const scoreMatch = scoreCell.match(/(\d+)\s*:\s*(\d+)/);
    if (!player1 || !player2 || !scoreMatch) continue;

    const formatMatch = kindCell.match(/(단판|\d+\s*판\s*\d+\s*선승)/);
    const format = formatMatch ? formatMatch[1].replace(/\s+/g, " ") : "";
    // 갈래 셀에 날짜가 같이 들어있는 경우가 있어 날짜 부분을 떼어낸다.
    const kind = (formatMatch
      ? kindCell.replace(formatMatch[0], "")
      : kindCell
    )
      .replace(/\d{4}\.\d{2}\.\d{2}/g, "")
      .replace(/\s+/g, " ")
      .trim();

    const maps = mapCell
      ? mapCell.split(",").map((m) => m.trim()).filter(Boolean)
      : [];
    const match = {
      date,
      kind,
      format,
      player1,
      score1: Number(scoreMatch[1]),
      score2: Number(scoreMatch[2]),
      player2,
      maps,
      sets: parseSets(cellText(row), player1, player2),
    };
    // 단판은 펼침이 없으니 목록 정보로 1세트를 채운다.
    if (!match.sets.length && format === "단판" && match.score1 + match.score2 === 1) {
      match.sets = [{
        set: 1,
        map: maps[0] || "",
        winner: match.score1 === 1 ? player1 : player2,
      }];
    }
    out.push(match);
  }
  return out;
}


const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UPLOAD_URL = "https://eloboard-matches.kpoppd.workers.dev/api/upload";
const DEFAULT_DAYS = 3;
const KIND_LABELS = {
  sponsor: "스폰",
  team: "팀리그",
  univ: "대학대전",
  bo5: "중장전",
  bo7: "끝장전",
  bo9: "멸망전",
};

// 진행 상황을 화면 위에 보여준다
const box = document.createElement("div");
box.style.cssText =
  "position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;" +
  "background:#222;color:#fff;padding:14px 16px;border-radius:12px;" +
  "font-size:16px;line-height:1.5;box-shadow:0 4px 20px rgba(0,0,0,.4)";
document.body.appendChild(box);
const show = (msg) => { box.textContent = msg; };

// 3일치는 페이지마다 10~15초, 7일치는 20~25초 무작위로 쉬며 천천히 읽는다
async function waitPage(label, waitRange) {
  const sec = waitRange[0] + Math.random() * (waitRange[1] - waitRange[0]);
  show(
    label + " 수집 중… 다음 페이지까지 약 " + Math.round(sec) + "초 쉬는 중이에요. " +
    "페이지마다 " + waitRange[0] + "~" + waitRange[1] + "초씩 쉬어서 전체 몇 분 걸릴 수 있으니 창을 닫지 마세요."
  );
  await sleep(sec * 1000);
}

// 한 갈래를 같은 사이트에서 가져온다(실패하면 예외)
async function collectKind(kindKey, from, to, waitRange) {
  const matches = [];
  let prevSignature = "";
  for (let page = 1; page <= 160; page++) {
    const params = new URLSearchParams({ p: String(page) });
    const upstreamKind = KINDS[kindKey];
    if (upstreamKind) params.set("kind", upstreamKind);
    const res = await fetch("/matches?" + params, { credentials: "same-origin" });
    if (!res.ok) throw new Error(KIND_LABELS[kindKey] + " 목록을 못 읽었어요 (" + res.status + ")");
    const allRows = parseMatches(await res.text());
    if (allRows.length === 0) break;
    const rows = allRows.filter((m) => m.date >= from && m.date <= to);
    const signature = allRows
      .map((r) => r.date + "|" + r.player1 + "|" + r.score1 + ":" + r.score2 + "|" + r.player2)
      .join(";");
    if (signature === prevSignature) break;
    prevSignature = signature;
    matches.push(...rows);
    if (allRows.some((m) => m.date < from)) break;
    await waitPage(KIND_LABELS[kindKey], waitRange);
  }
  // 대학대전·팀리그 상세 세트
  for (const m of matches) {
    if (!m.href || (m.sets && m.sets.length)) continue;
    const detail = await fetch(m.href, { credentials: "same-origin" });
    if (!detail.ok) throw new Error("상세 페이지를 못 읽었어요 (" + detail.status + ")");
    m.sets = parseDetailGames(await detail.text());
    await waitPage(KIND_LABELS[kindKey] + " 상세", waitRange);
  }
  return matches;
}

try {
  if (!/(^|\.)eloboard\.com$/.test(location.hostname)) {
    show("엘로보드 페이지에서 실행해줘. 엘로보드로 이동할게.");
    setTimeout(() => { location.href = "https://eloboard.com/matches"; }, 1200);
    return;
  }
  const daysInput = prompt(
    "며칠치를 가져올까? 기본은 최근 3일치야.\n" +
    "3일치: 3 입력 (페이지마다 10~15초 쉼)\n" +
    "7일치: 7 입력 (페이지마다 20~25초 쉼)",
    String(DEFAULT_DAYS)
  );
  if (daysInput === null) {
    show("취소했어.");
    setTimeout(() => box.remove(), 2000);
    return;
  }
  const collectDays = daysInput.trim() === "" ? DEFAULT_DAYS : Number(daysInput.trim());
  if (collectDays !== 3 && collectDays !== 7) {
    show("3 또는 7만 입력해줘. 취소했어.");
    setTimeout(() => box.remove(), 5000);
    return;
  }
  const waitRange = collectDays === 7 ? [20, 25] : [10, 15];
  const password = prompt("관리자 비밀번호를 입력해줘 (저장하지 않아요)");
  if (!password) {
    show("취소했어.");
    setTimeout(() => box.remove(), 2000);
    return;
  }
  const to = kstToday();
  const from = addDays(to, -(collectDays - 1));
  const kinds = {};
  let total = 0;
  for (const kindKey of Object.keys(KINDS)) {
    show("수집 중… " + KIND_LABELS[kindKey] + " (" + from + " ~ " + to + ", 최근 " + collectDays + "일치) — 페이지마다 " + waitRange[0] + "~" + waitRange[1] + "초 쉬며 천천히 읽어요. 전체 몇 분 걸릴 수 있으니 창을 닫지 마세요.");
    kinds[kindKey] = await collectKind(kindKey, from, to, waitRange);
    total += kinds[kindKey].length;
  }
  show("수집 끝: 총 " + total + "건. 저장 중…");
  const res = await fetch(UPLOAD_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-admin-password": password,
    },
    body: JSON.stringify({
      fetchedAt: new Date().toISOString(),
      from,
      to,
      days: collectDays,
      kinds,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new Error(data.error || ("저장 실패 (" + res.status + ")"));
  }
  show("저장 완료! 총 " + data.total + "건 (" + data.from + " ~ " + data.to + "). 이제 패널에서 볼 수 있어.");
} catch (e) {
  show("실패: " + (e && e.message ? e.message : e) + " — 다시 누르지 말고 잠시 뒤에 해봐.");
}
setTimeout(() => box.remove(), 30000);
})();
