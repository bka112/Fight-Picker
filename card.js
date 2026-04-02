exports.handler = async (event) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  try {
    const params = event.queryStringParameters || {};
    const eventId = params.eventId;

    // ── 1. Scoreboard (all upcoming + recent events) ─────────────
    const sbRes = await fetch(
      'https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard',
      { headers: { 'User-Agent': 'Mozilla/5.0' }, cache: 'no-cache' }
    );
    if (!sbRes.ok) throw new Error(`ESPN scoreboard ${sbRes.status}`);
    const sb = await sbRes.json();

    const now = new Date();

    const allEvents = (sb.events || []).map((e) => {
      const fights = parseFights(e.competitions || []);
      return {
        id: e.id,
        name: e.name || 'UFC Event',
        shortName: e.shortName || '',
        date: e.date,
        location: fmtVenue(e.competitions?.[0]?.venue),
        status: e.status?.type?.state || 'pre',
        fights,
      };
    });

    // ── 2. Find the current / next upcoming event ─────────────────
    const targetId = eventId || (() => {
      // prefer live or the soonest upcoming; fallback to most recent past
      const upcoming = allEvents.find((e) => {
        const cutoff = new Date(new Date(e.date).getTime() + 36 * 60 * 60 * 1000);
        return cutoff >= now || e.status === 'in';
      });
      return (upcoming || allEvents[allEvents.length - 1])?.id;
    })();

    // ── 3. Try to enrich the target event with the full fight card ─
    const target = allEvents.find((e) => e.id === targetId) || allEvents[0];

    if (target && target.fights.length < 12) {
      try {
        const sumRes = await fetch(
          `https://site.api.espn.com/apis/site/v2/sports/mma/ufc/summary?event=${target.id}`,
          { headers: { 'User-Agent': 'Mozilla/5.0' } }
        );
        if (sumRes.ok) {
          const sum = await sumRes.json();
          // The summary has richer per-fight data including prelims segments
          const enriched = parseSummaryFights(sum);
          if (enriched.length > target.fights.length) target.fights = enriched;
          // Try to get better location from summary
          const headerComp = sum.header?.competition || {};
          if (headerComp.venue) target.location = fmtVenue(headerComp.venue);
        }
      } catch (_) { /* keep scoreboard data */ }
    }

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({ upcoming: target, allEvents }),
    };

  } catch (err) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: err.message }),
    };
  }
};

// ── Helpers ────────────────────────────────────────────────────────

function parseFights(comps) {
  const fights = [];
  comps.forEach((comp, idx) => {
    const cs = comp.competitors || [];
    if (cs.length < 2) return;
    const f1 = cs[0]?.athlete?.displayName || cs[0]?.displayName || '';
    const f2 = cs[1]?.athlete?.displayName || cs[1]?.displayName || '';
    if (!f1 || !f2) return;
    const completed = comp.status?.type?.completed || false;
    const winner = completed
      ? cs.find((c) => c.winner)?.athlete?.displayName || null
      : null;
    fights.push({
      id: comp.id || `f${idx}`,
      f1, f2,
      div: comp.type?.text || comp.weightClass?.text || '',
      sec: idx < 6 ? 'main' : 'prelims',
      badge: idx === 0 ? 'Main Event' : idx === 1 ? 'Co-Main' : null,
      winner,
      completed,
    });
  });
  return fights;
}

function parseSummaryFights(data) {
  // The summary groups fights into mainCard / prelims / earlyPrelims
  const fights = [];
  const segments = [
    { key: 'mainCard',    sec: 'main'    },
    { key: 'prelims',     sec: 'prelims' },
    { key: 'earlyPrelims',sec: 'early'   },
  ];

  let globalIdx = 0;
  for (const { key, sec } of segments) {
    const bouts = data[key] || [];
    bouts.forEach((bout, localIdx) => {
      const cs = bout.competitors || bout.athletes || [];
      if (cs.length < 2) return;
      const f1 = cs[0]?.athlete?.displayName || cs[0]?.displayName || '';
      const f2 = cs[1]?.athlete?.displayName || cs[1]?.displayName || '';
      if (!f1 || !f2) return;
      const completed = bout.status?.type?.completed || bout.completed || false;
      const winner = completed
        ? cs.find((c) => c.winner)?.athlete?.displayName || null
        : null;
      fights.push({
        id: bout.id || `${sec}${localIdx}`,
        f1, f2,
        div: bout.type?.text || bout.weightClass?.text || bout.division || '',
        sec,
        badge: globalIdx === 0 ? 'Main Event' : globalIdx === 1 ? 'Co-Main' : null,
        winner,
        completed,
      });
      globalIdx++;
    });
  }

  // fallback: if summary used competitions instead
  if (!fights.length && data.competitions) {
    return parseFights(data.competitions);
  }
  return fights;
}

function fmtVenue(venue) {
  if (!venue) return '';
  return [venue.fullName, venue.address?.city, venue.address?.country]
    .filter(Boolean)
    .join(', ');
}
