// 남은 일정 다시 짜기 (Claude) — 일정 탭 '못 간 곳 · 남은 일정 정리'에서 담당자만 사용
//   POST /api/replan   body: { code, admin, today, days:[...], pending:[...] }
//   → { summary, moves:[{key, fromDay, toDay, toLabel, toTime, reason}], drops:[{key, fromDay, reason}], warnings:[...] , model }
//   · 입장 코드 + 담당자 코드를 Supabase check_admin_code 로 확인 (틀린 횟수 제한 포함)
//   · 제안만 돌려줌 — 적용(일정 옮김 기록)은 화면에서 담당자가 하나씩 고름
//   · Anthropic 키는 Vercel 비밀 설정(ANTHROPIC_API_KEY)에만 있음

const MODELS = ['claude-sonnet-5-5', 'claude-sonnet-4-6'];
const ORIGINS = /^https:\/\/(hawaii-seven\.vercel\.app|hawaii-[a-z0-9-]+-aniac1\.vercel\.app)(\/|$)/;
const MAX_BODY = 60 * 1024;

const hits = new Map();
function limited(ip) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 10;
  const a = (hits.get(ip) || []).filter(t => now - t < win);
  a.push(now); hits.set(ip, a);
  if (hits.size > 5000) hits.clear();
  return a.length > max;
}

const PROMPT = `너는 하와이 오아후 가족 여행(3가족 8명, 아이 포함, 숙소 와이키키 힐튼 하와이안 빌리지, 미니밴 렌터카)의 일정 조정 도우미야.
아래 JSON은 "오늘 이후 남은 일정"과 "못 간 곳(건너뛴 일정)"이야.
목표: 못 간 곳 중 가치 있는 것을 남은 날짜에 무리 없이 다시 넣고, 너무 빡빡하면 빼도 되는 것을 골라 줘.

반드시 지킬 것:
- locked: true 인 일정(예약·시간 고정)은 절대 옮기거나 빼지 마.
- 마지막 날(귀국일)에는 새 일정을 넣지 마.
- 하나우마 베이는 월·화요일 휴무.
- 같은 날에 섬 반대편 두 곳을 넣지 말고, 그날 이미 가는 지역 근처면 우선 넣어 (예: 노스쇼어·카네오헤·카일루아·와이키키 근처).
- 하루에 큰 일정은 3개를 넘기지 마. 아이들이 있으니 쉬는 시간을 남겨.
- 옮길 칸 이름(toLabel)은 오전/점심/오후/저녁 중 하나, toTime 은 "HH:MM" 또는 null.
- 남은 일정(옮길 수 있는 것, locked 아님)을 다른 날로 바꾸는 것도 꼭 필요하면 제안해도 돼.

답은 propose_plan 도구로만 줘. summary·reason·warnings는 한국어로 짧게.`;

// 답 형식을 도구 입력으로 받아서 JSON이 깨지지 않게 함
const PLAN_TOOL = {
  name: 'propose_plan',
  description: '남은 일정 재조정 제안',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: '한국어 2~3문장 요약' },
      moves: { type: 'array', items: { type: 'object', properties: {
        key: { type: 'string' }, toDay: { type: 'integer' }, toLabel: { type: 'string', enum: ['오전', '점심', '오후', '저녁'] },
        toTime: { type: ['string', 'null'], description: 'HH:MM 또는 null' }, reason: { type: 'string' } }, required: ['key', 'toDay', 'toLabel', 'reason'] } },
      drops: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, reason: { type: 'string' } }, required: ['key', 'reason'] } },
      warnings: { type: 'array', items: { type: 'string' } }
    },
    required: ['summary', 'moves', 'drops', 'warnings']
  }
};

async function checkAdmin(code, adminCode) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) return { error: 'no supabase' };
  const r = await fetch(`${url.replace(/\/$/, '')}/rest/v1/rpc/check_admin_code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` },
    body: JSON.stringify({ p_code: code, p_admin: adminCode })
  });
  if (r.ok) return { ok: (await r.json()) === true };
  const t = await r.text();
  if (/P0429|too_many_attempts/.test(t)) return { locked: true };
  return { error: 'admin check ' + r.status };
}

const str = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);

function cleanInput(body) {
  const days = (Array.isArray(body.days) ? body.days : []).slice(0, 11).map(d => ({
    day: Number(d.day), date: str(d.date, 20), title: str(d.title, 80),
    slots: (Array.isArray(d.slots) ? d.slots : []).slice(0, 12).map(s => ({
      key: str(s.key, 60), label: str(s.label, 10), time: str(s.time, 5) || null,
      place: str(s.place, 80), desc: str(s.desc, 120), locked: s.locked === true, status: str(s.status, 10) || null
    }))
  })).filter(d => d.day >= 1 && d.day <= 11);
  const pending = (Array.isArray(body.pending) ? body.pending : []).slice(0, 30).map(p => ({
    key: str(p.key, 60), fromDay: Number(p.fromDay), label: str(p.label, 10), place: str(p.place, 80), desc: str(p.desc, 120), memo: str(p.memo, 120)
  }));
  return { today: Number(body.today) || null, days, pending };
}

async function askClaude(apiKey, input) {
  let lastErr = null;
  for (const model of MODELS) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model, max_tokens: 2000,
        tools: [PLAN_TOOL], tool_choice: /sonnet-5/.test(model) ? { type: 'auto' } : { type: 'tool', name: 'propose_plan' },   // 5 계열은 도구 강제 지정을 받지 않음
        messages: [{ role: 'user', content: PROMPT + '\n\n' + JSON.stringify(input) }]
      })
    });
    if (r.status === 404 || r.status === 400) { lastErr = new Error(model + ' ' + r.status); console.log('anthropic', model, r.status, (await r.text()).slice(0, 200)); continue; }
    if (!r.ok) { const e = new Error('anthropic ' + r.status); e.status = r.status; throw e; }
    const out = await r.json();
    const use = (out.content || []).find(c => c.type === 'tool_use' && c.name === 'propose_plan');
    if (!use || !use.input) { lastErr = new Error(model + ' no plan'); console.log('anthropic', model, 'no plan'); continue; }
    return { data: use.input, model };
  }
  throw lastErr || new Error('no model');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  const from = req.headers.origin || req.headers.referer || '';
  if (from && !ORIGINS.test(from)) return res.status(403).json({ error: 'forbidden' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
  if (limited(ip)) return res.status(429).json({ error: 'too many' });

  const raw = typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {});
  if (raw.length > MAX_BODY) return res.status(413).json({ error: 'too large' });
  let body; try { body = JSON.parse(raw); } catch (e) { return res.status(400).json({ error: 'json' }); }
  const code = String(body.code || ''), adminCode = String(body.admin || '');
  if (!/^\d{6}$/.test(code)) return res.status(401).json({ error: 'code' });
  if (!/^\d{4,8}$/.test(adminCode)) return res.status(403).json({ error: 'admin' });

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'no key' });

  try {
    const c = await checkAdmin(code, adminCode);
    if (c.locked) return res.status(429).json({ error: 'locked' });
    if (c.error) return res.status(502).json({ error: c.error });
    if (!c.ok) return res.status(403).json({ error: 'admin' });

    const input = cleanInput(body);
    if (!input.days.length) return res.status(400).json({ error: 'no days' });
    const { data, model } = await askClaude(apiKey, input);

    // 제안 검사: 있는 일정만, 잠긴 일정·과거 날짜·마지막 날로는 안 옮김
    const all = new Map();
    input.days.forEach(d => d.slots.forEach(s => all.set(s.key, { day: d.day, locked: s.locked })));
    input.pending.forEach(p => all.set(p.key, { day: p.fromDay, locked: false }));
    const dayNums = input.days.map(d => d.day);
    const lastDay = Math.max(...dayNums);
    const LABELS = ['오전', '점심', '오후', '저녁'];
    const moves = (Array.isArray(data.moves) ? data.moves : []).map(m => ({
      key: str(m.key, 60), toDay: Number(m.toDay), toLabel: LABELS.includes(m.toLabel) ? m.toLabel : '오후',
      toTime: /^\d{1,2}:\d{2}$/.test(String(m.toTime || '')) ? String(m.toTime) : null, reason: str(m.reason, 160)
    })).filter(m => {
      const s = all.get(m.key);
      return s && !s.locked && dayNums.includes(m.toDay) && m.toDay !== lastDay;
    }).map(m => Object.assign(m, { fromDay: all.get(m.key).day })).slice(0, 15);
    const drops = (Array.isArray(data.drops) ? data.drops : []).map(d => ({ key: str(d.key, 60), reason: str(d.reason, 160) }))
      .filter(d => all.has(d.key) && !all.get(d.key).locked).map(d => Object.assign(d, { fromDay: all.get(d.key).day })).slice(0, 15);
    const warnings = (Array.isArray(data.warnings) ? data.warnings : []).map(w => str(w, 160)).filter(Boolean).slice(0, 6);
    return res.status(200).json({ summary: str(data.summary, 400), moves, drops, warnings, model });
  } catch (e) {
    console.log('replan', e.message);
    return res.status(e.status === 429 ? 429 : 502).json({ error: 'plan failed' });
  }
}
