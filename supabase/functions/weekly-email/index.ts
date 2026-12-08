// supabase/functions/weekly-email/index.ts
//
// 다음주(월~금) 휴가/출장 일정 이메일 본문(HTML)을 생성해서 반환하는 Edge Function.
// index.html의 "다음주 일정 메일 초안" 로직과 동일한 규칙을 서버에서 재현합니다.
//
// ⚠️ ATTENDANCE_TYPES는 index.html과 반드시 같이 맞춰야 합니다.
//    여기에 없는 유형은 메일에서 조용히 누락됩니다.
//
// 배포: supabase functions deploy weekly-email
// 호출: POST https://<project-ref>.functions.supabase.co/weekly-email
// 응답: { "subject": "...", "html": "..." }

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const ATTENDANCE_TYPES: Record<string, { label: string; category: string }> = {
  VACATION: { label: "연차", category: "vacation" },
  HALF_DAY: { label: "반차", category: "vacation" },
  SUMMER_VACATION: { label: "하기휴가", category: "special" },
  REWARD: { label: "포상휴가", category: "special" },
  ETC: { label: "기타", category: "special" },
  TRIP_BUS: { label: "출장 (일반/K)", category: "trip" },
  TRIP_TRAINING: { label: "출장 (연수원)", category: "trip" },
  EXTERNAL_EDU: { label: "외부교육", category: "trip" },
  FAMILY_JOY: { label: "경조사 (경사)", category: "family" },
  FAMILY_SORROW: { label: "경조사 (조사)", category: "family" },
};

const DAY_NAMES = ["일", "월", "화", "수", "목", "금", "토"];

const WEEKLY_QUOTES = [
  { text: "성공은 열정을 잃지 않고 실패를 거듭할 수 있는 능력이다.", author: "윈스턴 처칠" },
  { text: "오늘 할 수 있는 일을 내일로 미루지 마라.", author: "벤저민 프랭클린" },
  { text: "행동이 반드시 행복을 가져오지는 않지만, 행동 없이 행복은 없다.", author: "벤저민 디즈레일리" },
  { text: "시작이 반이다.", author: "아리스토텔레스" },
  { text: "멀리 가려면 함께 가라.", author: "아프리카 속담" },
  { text: "준비된 자에게 기회가 온다.", author: "루이 파스퇴르" },
  { text: "어제로부터 배우고, 오늘을 살고, 내일을 희망하라.", author: "알버트 아인슈타인" },
  { text: "최선을 다한 하루에는 후회가 없다.", author: "격언" },
  { text: "팀워크는 평범한 사람들이 비범한 결과를 내게 한다.", author: "앤드류 카네기" },
  { text: "포기하지 않는 한 실패한 것이 아니다.", author: "에이브러햄 링컨" },
];

const WEATHER_LOCATIONS = {
  incheon: { label: "인천", lat: 37.4563, lon: 126.7052 },
  gwangju: { label: "광주", lat: 35.1595, lon: 126.8526 },
};

function pad(n: number) { return String(n).padStart(2, "0"); }
function dateKey(y: number, m: number, d: number) { return `${y}-${pad(m)}-${pad(d)}`; }
function escapeHtml(str: string) {
  return String(str ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string)
  );
}
function fmtDayLabel(d: { month: number; day: number; dayName: string }) {
  return `${d.month}.${d.day}(${d.dayName})`;
}

function getNextWeekWeekdays() {
  const now = new Date();
  const dow = now.getDay();
  const daysUntilNextMonday = ((8 - dow) % 7) || 7;
  const monday = new Date(now);
  monday.setDate(now.getDate() + daysUntilNextMonday);

  const days = [];
  for (let i = 0; i < 5; i++) {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    days.push({
      year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(),
      dateStr: dateKey(d.getFullYear(), d.getMonth() + 1, d.getDate()),
      dayName: DAY_NAMES[d.getDay()],
    });
  }
  return days;
}

function isoWeekNumber(date: Date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
}

function classifyWeather(code: number) {
  if (code === 0 || code === 1) return "☀️";
  if ([2, 3, 45, 48].includes(code)) return "☁️";
  if ([71, 73, 75, 77, 85, 86].includes(code)) return "❄️";
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99].includes(code)) return "🌧️";
  return null;
}

async function fetchLocationWeather(lat: number, lon: number) {
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=Asia%2FSeoul&forecast_days=16`;
    const res = await fetch(url);
    if (!res.ok) return {} as Record<string, { icon: string; tmin: number; tmax: number }>;
    const data = await res.json();
    const { time, weather_code, temperature_2m_max, temperature_2m_min } = data.daily || {};
    const map: Record<string, { icon: string; tmin: number; tmax: number }> = {};
    (time || []).forEach((d: string, i: number) => {
      const icon = classifyWeather(weather_code[i]);
      if (icon) map[d] = { icon, tmin: Math.round(temperature_2m_min[i]), tmax: Math.round(temperature_2m_max[i]) };
    });
    return map;
  } catch {
    return {};
  }
}
function weatherCellHtml(map: Record<string, { icon: string; tmin: number; tmax: number }>, dateStr: string) {
  const w = map[dateStr];
  if (!w) return '<span style="color:#94a3b8;">-</span>';
  return `${w.icon} ${w.tmin}~${w.tmax}℃`;
}

Deno.serve(async (_req: Request) => {
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")! // RLS 우회 — service_role은 이 함수 밖으로 절대 나가지 않음
    );

    const week = getNextWeekWeekdays();
    const startKey = week[0].dateStr;
    const endKey = week[4].dateStr;

    const { data: profiles, error: profilesErr } = await supabase.from("profiles").select("*");
    if (profilesErr) throw profilesErr;
    const profileList: { id: string; name: string }[] = profiles || [];

    const { data: attendance, error: attErr } = await supabase
      .from("attendance").select("*").gte("date", startKey).lte("date", endKey);
    if (attErr) throw attErr;

    const profileById = new Map(profileList.map((p) => [p.id, p]));

    // 휴가 계획: 날짜별로 vacation/special/family 카테고리 이름 모음
    const leaveRows = week.map((day) => {
      const names: string[] = [];
      (attendance || []).forEach((att: any) => {
        if (att.date !== day.dateStr) return;
        const t = ATTENDANCE_TYPES[att.type];
        if (!t || t.category === "work" || t.category === "trip") return;
        const person = profileById.get(att.member_id);
        const name = person ? person.name : "(알수없음)";
        names.push(att.type === "VACATION" ? name : `${name}(${t.label})`);
      });
      return { day, names };
    });

    // 출장·외부교육 계획: 팀원+유형+메모 기준 연속 날짜를 기간으로 병합
    const tripEntries: any[] = [];
    (attendance || []).forEach((att: any) => {
      const t = ATTENDANCE_TYPES[att.type];
      if (!t || t.category !== "trip") return;
      const day = week.find((d) => d.dateStr === att.date);
      if (!day) return;
      const person = profileById.get(att.member_id);
      tripEntries.push({ empName: person ? person.name : "(알수없음)", day, type: att.type, label: t.label, memo: att.memo || "" });
    });
    tripEntries.sort((a, b) => (a.empName + a.day.dateStr).localeCompare(b.empName + b.day.dateStr));

    const tripGroups: any[] = [];
    tripEntries.forEach((entry) => {
      const last = tripGroups[tripGroups.length - 1];
      const isConsecutive = last &&
        last.empName === entry.empName && last.type === entry.type && last.memo === entry.memo &&
        (new Date(entry.day.year, entry.day.month - 1, entry.day.day).getTime() -
          new Date(last.endDay.year, last.endDay.month - 1, last.endDay.day).getTime()) === 86400000;
      if (isConsecutive) last.endDay = entry.day;
      else tripGroups.push({ empName: entry.empName, type: entry.type, label: entry.label, memo: entry.memo, startDay: entry.day, endDay: entry.day });
    });

    const [incheonWeather, gwangjuWeather] = await Promise.all([
      fetchLocationWeather(WEATHER_LOCATIONS.incheon.lat, WEATHER_LOCATIONS.incheon.lon),
      fetchLocationWeather(WEATHER_LOCATIONS.gwangju.lat, WEATHER_LOCATIONS.gwangju.lon),
    ]);

    const rangeLabel = `${fmtDayLabel(week[0])} ~ ${fmtDayLabel(week[4])}`;
    const quote = WEEKLY_QUOTES[isoWeekNumber(new Date(week[0].year, week[0].month - 1, week[0].day)) % WEEKLY_QUOTES.length];

    const leaveTableRows = leaveRows.map(({ day, names }) => `
      <tr>
        <td style="border:1px solid #ccc;padding:6px 10px;text-align:center;white-space:nowrap;">${fmtDayLabel(day)}</td>
        <td style="border:1px solid #ccc;padding:6px 10px;text-align:center;white-space:nowrap;">${weatherCellHtml(incheonWeather, day.dateStr)}</td>
        <td style="border:1px solid #ccc;padding:6px 10px;text-align:center;white-space:nowrap;">${weatherCellHtml(gwangjuWeather, day.dateStr)}</td>
        <td style="border:1px solid #ccc;padding:6px 10px;">${names.length ? escapeHtml(names.join(", ")) : "-"}</td>
      </tr>`).join("");

    const tripTableRows = tripGroups.length ? tripGroups.map((g) => {
      const range = g.startDay.dateStr === g.endDay.dateStr ? fmtDayLabel(g.startDay) : `${fmtDayLabel(g.startDay)} ~ ${fmtDayLabel(g.endDay)}`;
      return `
      <tr>
        <td style="border:1px solid #ccc;padding:6px 10px;white-space:nowrap;">${escapeHtml(g.empName)}</td>
        <td style="border:1px solid #ccc;padding:6px 10px;white-space:nowrap;">${range}</td>
        <td style="border:1px solid #ccc;padding:6px 10px;">${escapeHtml(g.label)}</td>
        <td style="border:1px solid #ccc;padding:6px 10px;">${escapeHtml(g.memo)}</td>
      </tr>`;
    }).join("") : `<tr><td colspan="4" style="border:1px solid #ccc;padding:6px 10px;text-align:center;color:#888;">예정된 출장·외부교육이 없습니다.</td></tr>`;

    const html = `
      <p style="font-size:13px;color:#334155;margin:0 0 12px;">다음주(${rangeLabel}) 휴가/출장 일정을 공유드립니다.</p>
      <p style="font-weight:bold;margin:16px 0 6px;">✅ 휴가 계획</p>
      <table style="border-collapse:collapse;font-size:12.5px;">
        <thead>
          <tr style="background:#1e293b;color:#fff;">
            <th style="border:1px solid #ccc;padding:6px 10px;">날짜</th>
            <th style="border:1px solid #ccc;padding:6px 10px;">인천 날씨</th>
            <th style="border:1px solid #ccc;padding:6px 10px;">광주 날씨</th>
            <th style="border:1px solid #ccc;padding:6px 10px;text-align:left;">연차</th>
          </tr>
        </thead>
        <tbody>${leaveTableRows}</tbody>
      </table>
      <p style="font-weight:bold;margin:18px 0 6px;">✅ 출장 · 외부교육 계획</p>
      <table style="border-collapse:collapse;font-size:12.5px;">
        <thead>
          <tr style="background:#1e293b;color:#fff;">
            <th style="border:1px solid #ccc;padding:6px 10px;">팀원</th>
            <th style="border:1px solid #ccc;padding:6px 10px;">일정</th>
            <th style="border:1px solid #ccc;padding:6px 10px;">구분</th>
            <th style="border:1px solid #ccc;padding:6px 10px;">장소 / 비고</th>
          </tr>
        </thead>
        <tbody>${tripTableRows}</tbody>
      </table>
      <p style="font-weight:bold;margin:18px 0 6px;">💬 이번주의 한마디</p>
      <p style="font-size:13px;color:#334155;margin:0;padding:10px 14px;background:#f8fafc;border-left:3px solid #1e293b;font-style:italic;">
        "${escapeHtml(quote.text)}" <span style="font-style:normal;color:#64748b;">— ${escapeHtml(quote.author)}</span>
      </p>`;

    const subject = `[L&D팀] 다음주 휴가/출장 일정 안내 (${fmtDayLabel(week[0])}~${fmtDayLabel(week[4])})`;

    return new Response(JSON.stringify({ subject, html }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    return new Response(JSON.stringify({ error: String(err) }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
