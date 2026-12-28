/* Hardwood Sim — UI: game picker, animated replay of one simulated game, projections, injuries/minutes. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const VQ = (() => { try { return new URL(document.currentScript.src).search; } catch (e) { return ""; } })(); // version tag, so browsers fetch fresh files after each update

  let model = null, cur = { away: null, home: null }, outSet = new Set(), minutes = {}, seed = 1, game = null;
  const userOut = {}; // player id -> true (out) / false (in): your edits, kept across games and used by the slate
  const defaultOutSet = () => new Set(NBASim.defaultOut(model, Object.keys(model.teams)));
  let defOut = null;
  function outFor(teams) {
    const s = new Set();
    for (const t of teams) for (const p of model.teams[t].players) {
      const o = userOut[p.id] != null ? userOut[p.id] : defOut.has(p.id);
      if (o) s.add(p.id);
    }
    return s;
  }
  let idx = -1, playing = false, timer = null, speed = 1;
  let projResult = null, projStale = true, worker = null;
  const lines = {}; // user-entered prop lines: key `${id}|${stat}`
  const gameLines = {}; // game id -> {spread, total}: market lines you typed (shared by Slate and Projections)
  let curGameId = null;
  let slate = null, slateWorker = null, slateStale = true;
  const players = {}; // id -> {name, short, team, pos}
  const colCache = {};

  // ---------------- colors ----------------
  const lumOf = (hex) => { const n = parseInt(String(hex).replace("#", ""), 16); return isNaN(n) ? 0 : (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255; };
  function teamColor(T) { // dark primaries (navy, black) read poorly on the dark UI: use the alternate color when it's livelier
    if (lumOf(T.color) < 0.25 && T.alt && lumOf(T.alt) > 0.3 && lumOf(T.alt) < 0.9) return bright(T.alt);
    return bright(T.color);
  }
  function bright(hex) { // lift dark team colors so they read on the dark background
    const n = parseInt(String(hex).replace("#", ""), 16);
    if (isNaN(n)) return "#9aa";
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (lum < 0.42) {
      const k = Math.min(0.6, (0.42 - lum) * 1.6 + 0.15);
      r += (255 - r) * k; g += (255 - g) * k; b += (255 - b) * k;
    }
    return `rgb(${r | 0},${g | 0},${b | 0})`;
  }
  const col = (t) => colCache[t] || (colCache[t] = model && model.teams[t] ? teamColor(model.teams[t]) : "#9aa");

  // ---------------- boot ----------------
  // The model is built twice a day; refresh who's out from ESPN's injury report when the page opens (waits up to
  // 2.5 s so the first simulations already use it). Your own in/out toggles still win.
  function freshInjuries(m) {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const t = setTimeout(() => ctl && ctl.abort(), 2500);
    return fetch("https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries", { cache: "no-store", signal: ctl && ctl.signal }).then((r) => r.json()).then((j) => {
      const now = {};
      for (const tm of j.injuries || []) for (const inj of tm.injuries || []) {
        const id = String((inj.athlete || {}).id || "");
        if (id) now[id] = { st: String(inj.status || "").trim(), note: String(inj.shortComment || "").slice(0, 140) };
      }
      if (Object.keys(now).length < 10) return []; // feed looks broken: keep the build's list
      const changes = [];
      for (const tm in m.teams) for (const p of m.teams[tm].players) {
        const was = !!p.out, n = now[p.id], away = /^Not with team/.test(p.status || "");
        if (n) { p.status = n.st; p.inj_note = n.note; p.out = /^(out|injured reserve|suspension)$/i.test(n.st) || away; }
        else if (p.inj_note != null && p.inj_note !== "" || /^(out|day-to-day|questionable|doubtful|suspension)$/i.test(p.status || "")) { // off the report now
          p.status = away ? p.status : ""; p.inj_note = ""; p.out = away;
        }
        if (was !== p.out) changes.push(`${p.short || p.name} ${p.out ? "out" : "back"}`);
      }
      m.injuries_live = new Date().toISOString();
      return changes;
    }).catch(() => []).finally(() => clearTimeout(t));
  }
  fetch("data/model.json").then((r) => r.json()).then((m) => freshInjuries(m).then((ch) => [m, ch])).then(([m, injChanges]) => {
    model = m;
    defOut = defaultOutSet();
    if (injChanges.length) setTimeout(() => toast(`Injury report updated since the last build: ${injChanges.slice(0, 4).join(", ")}${injChanges.length > 4 ? ` +${injChanges.length - 4} more` : ""}`), 800);
    for (const t in m.teams) for (const p of m.teams[t].players) players[p.id] = { name: p.name, short: p.short, team: t, pos: p.pos };
    $("dataLine").textContent = `${m.season_label} season · data through ${fmtDate(m.through)} · built ${m.generated}`;
    initPicker();
    initTabs();
    initControls();
    initBets();
    initDock();
    setTimeout(() => { loadEspnProps($("dateSel").value); loadFanDuel($("dateSel").value); renderFdBox(); }, 0); // sportsbook lines for the chosen date
    if (basis !== "season" && basis !== "blend") basis = model.default_basis || "season";
    $("basisSel").value = basis;
    $("basisSel").onchange = () => {
      basis = $("basisSel").value;
      try { localStorage.setItem("hw_basis", basis); } catch (e) {}
      projStale = true; projResult = null; slateStale = true;
      newGame(seed);
      if (activeTab() === "proj") runProjections();
      if (activeTab() === "slate" || activeTab() === "today") runSlate();
      if (activeTab() === "edges") renderEdges();
      toast(basis === "season" ? "Model now uses this season's stats only (Edges stays on blended)" : "Model now blends this season with last season");
    };
    applyMode();
    document.body.dataset.tab = "today";
    $("modeSimple").onclick = () => { simple = true; applyMode(); if (slate) renderToday(); };
    $("modeAdv").onclick = () => { simple = false; applyMode(); if (slate) renderToday(); };
    initSearch();
    if (fromHash()) {
      document.body.dataset.tab = "watch";
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === "watch"));
      document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("active", p.id === "tab-watch"));
    } else {
      selectGame(defaultGame());
      runSlate();
      loadLogs();
    }
  }).catch((e) => { $("dataLine").textContent = "Could not load data/model.json — serve this folder over http (see README). " + e; });

  const todayET = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
  function fmtDate(d) {
    const [y, mo, da] = d.split("-").map(Number);
    return new Date(Date.UTC(y, mo - 1, da, 12)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  }
  function fmtDay(d) {
    const [y, mo, da] = d.split("-").map(Number);
    return new Date(Date.UTC(y, mo - 1, da, 12)).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  }
  const tipTime = (iso) => { try { return new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" }); } catch (e) { return ""; } };

  function defaultDate() {
    const dates = [...new Set(model.schedule.map((g) => g.date))];
    const t = todayET();
    return dates.find((d) => d >= t) || dates[dates.length - 1];
  }
  function defaultGame() {
    const d = defaultDate();
    return model.schedule.find((g) => g.date === d) || model.schedule[model.schedule.length - 1];
  }

  // ---------------- picker ----------------
  function initPicker() {
    const dates = [...new Set(model.schedule.map((g) => g.date))];
    const def = defaultDate(), t = todayET();
    $("dateSel").innerHTML = dates.map((d) => `<option value="${d}" ${d === def ? "selected" : ""}>${fmtDay(d)}${d === t ? " (today)" : ""}</option>`).join("");
    $("dateSel").onchange = () => { loadEspnProps($("dateSel").value); loadFanDuel($("dateSel").value); renderFdBox(); renderGames(); slateStale = true; if (activeTab() === "slate" || activeTab() === "today") runSlate(); if (activeTab() === "dvp") renderDvp(); if (activeTab() === "edges") renderEdges(); };
    const teams = Object.keys(model.teams).sort();
    const opts = teams.map((t) => `<option>${t}</option>`).join("");
    $("awaySel").innerHTML = opts; $("homeSel").innerHTML = opts;
    $("awaySel").onchange = $("homeSel").onchange = () => {
      if ($("awaySel").value !== $("homeSel").value) selectGame({ away: $("awaySel").value, home: $("homeSel").value });
    };
    $("neutralChk").onchange = $("restAway").onchange = $("restHome").onchange = () => { newGame(seed); projStale = true; if (activeTab() === "proj") runProjections(); };
    renderGames();
  }
  function renderGames() {
    const d = $("dateSel").value;
    $("gameList").innerHTML = model.schedule.filter((g) => g.date === d).map((g) => {
      const tail = g.home_score != null ? ` <span class="fin">${g.away_score}-${g.home_score}</span>` : ` <span class="fin">${tipTime(g.start)}</span>`;
      const sel = g.away === cur.away && g.home === cur.home ? "sel" : "";
      const bb = (t) => (restCat(t, g.date) === "b2b" ? `<span class="b2b" title="second night of a back-to-back">B2B</span>` : "");
      return `<button class="${sel}" data-id="${g.id}">${g.away}${bb(g.away)} @ ${g.home}${bb(g.home)}${tail}</button>`;
    }).join("") || `<span class="dim">No games on this date.</span>`;
    $("gameList").querySelectorAll("button").forEach((b) => (b.onclick = () => selectGame(model.schedule.find((g) => g.id === b.dataset.id))));
  }
  const REST_LBL = { b2b: "B2B", "1": "1 day", "2+": "2+ days" };
  function restCat(team, date) { // days off before a game on `date`, from the schedule
    if (!date) return "1";
    let prev = null;
    for (const g of model.schedule) if ((g.home === team || g.away === team) && g.date < date && (!prev || g.date > prev)) prev = g.date;
    if (!prev) return "1";
    const days = Math.round((Date.parse(date) - Date.parse(prev)) / 864e5) - 1;
    return days <= 0 ? "b2b" : days === 1 ? "1" : "2+";
  }
  function schedFor(a, h) {
    const d = $("dateSel").value;
    return model.schedule.find((g) => g.away === a && g.home === h && g.date === d) ||
      model.schedule.find((g) => g.away === a && g.home === h && g.home_score == null) || null;
  }
  function selectGame(g, s) {
    if (!g || !model.teams[g.away] || !model.teams[g.home]) return;
    cur = { away: g.away, home: g.home };
    $("awaySel").value = g.away; $("homeSel").value = g.home;
    $("neutralChk").checked = !!g.neutral;
    outSet = outFor([g.away, g.home]);
    document.documentElement.style.setProperty("--away", col(g.away));
    document.documentElement.style.setProperty("--home", col(g.home));
    const sg = schedFor(g.away, g.home);
    curGameId = sg ? sg.id : null;
    const gl = (sg && gameLines[sg.id]) || {};
    $("mSpread").value = gl.spread != null ? gl.spread : sg && sg.home_spread != null ? sg.home_spread : "";
    $("mTotal").value = gl.total != null ? gl.total : sg && sg.total != null ? sg.total : "";
    $("mktNote").textContent = gl.spread == null && sg && sg.home_spread != null ? "closing lines" : "";
    $("spreadLbl").textContent = `${g.home} spread`;
    $("restAwayLbl").textContent = g.away; $("restHomeLbl").textContent = g.home;
    $("restAway").value = restCat(g.away, sg ? sg.date : g.date);
    $("restHome").value = restCat(g.home, sg ? sg.date : g.date);
    renderGames(); renderRoster();
    projStale = true; projResult = null;
    $("projOut").classList.add("hidden"); $("runInfo").textContent = "";
    newGame(s || randSeed());
    if (activeTab() === "proj") runProjections();
  }
  const randSeed = () => Math.floor(Math.random() * 1e9);

  // ---------------- tabs ----------------
  const activeTab = () => (document.querySelector(".tab.active") || {}).dataset.tab;
  function initTabs() {
    document.querySelectorAll(".tab").forEach((t) => (t.onclick = () => {
      document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
      document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("active", p.id === "tab-" + t.dataset.tab));
      document.body.dataset.tab = t.dataset.tab;
      if (t.dataset.tab === "proj" && projStale) runProjections();
      if (t.dataset.tab === "dvp") renderDvp();
      if (t.dataset.tab === "track") renderTracker();
      if (t.dataset.tab === "live") { startLive(); renderLive(); } else stopLive();
      if (t.dataset.tab === "edges") renderEdges();
      if (t.dataset.tab === "bets") renderBets();
      if (t.dataset.tab === "season") renderSeason();
      if ((t.dataset.tab === "slate" || t.dataset.tab === "today") && (slateStale || !slate || slate.date !== $("dateSel").value)) runSlate();
      else if (t.dataset.tab === "today") renderToday();
    }));
  }

  // ---------------- watch ----------------
  function initControls() {
    $("btnPlay").onclick = () => (playing ? pause() : play());
    $("btnStep").onclick = () => { pause(); step(); };
    $("btnQtr").onclick = () => {
      pause();
      const q = idx >= 0 ? game.events[idx].q : 1;
      let j = idx + 1;
      while (j < game.events.length - 1 && !(game.events[j].kind === "endq" && game.events[j].q >= q)) j++;
      idx = j; show(idx, false);
      if (idx >= game.events.length - 1) showFinal();
    };
    $("btnEnd").onclick = () => { pause(); idx = game.events.length - 1; show(idx, false); showFinal(); };
    $("btnNew").onclick = () => newGame(randSeed());
    $("speedSel").onchange = () => (speed = +$("speedSel").value);
    $("btnShare").onclick = () => {
      const url = location.href.split("#")[0] + `#${cur.away}@${cur.home}/${seed}`;
      navigator.clipboard && navigator.clipboard.writeText(url);
      $("btnShare").textContent = "Copied"; setTimeout(() => ($("btnShare").textContent = "Copy link"), 1200);
    };
    $("btnRun").onclick = runProjections;
    $("statSel").onchange = $("teamFilter").onchange = renderProps;
    $("mSpread").onchange = $("mTotal").onchange = () => {
      $("mktNote").textContent = "";
      if (curGameId) gameLines[curGameId] = { spread: num($("mSpread").value), total: num($("mTotal").value) };
      if (projResult) renderProjections();
      if (slate) renderSlateGames();
    };
    $("btnSlate").onclick = runSlate;
    $("slateStat").onchange = $("slateGame").onchange = $("slateSort").onchange = renderSlateProps;
    $("slateSearch").oninput = renderSlateProps;
    $("btnSlateCsv").onclick = slateCsv;
    $("btnPaste").onclick = applyPaste;
    initSgp();
    $("ladMarket").onchange = renderGameLadder;
    $("dvpPos").onchange = $("dvpWin").onchange = $("dvpTonight").onchange = renderDvp;
    $("btnCsv").onclick = downloadCsv;
  }
  function fromHash() {
    const m = location.hash.match(/^#([A-Z]{2,4})@([A-Z]{2,4})(?:\/(\d+))?/);
    if (!m || !model.teams[m[1]] || !model.teams[m[2]]) return false;
    const g = model.schedule.find((x) => x.away === m[1] && x.home === m[2] && x.home_score == null);
    if (g) $("dateSel").value = g.date;
    selectGame(g || { away: m[1], home: m[2] }, m[3] ? +m[3] : undefined);
    return true;
  }

  function teamMinutes(teams) {
    const m = {};
    for (const t of teams) for (const p of model.teams[t].players) if (minutes[p.id] != null) m[p.id] = minutes[p.id];
    return m;
  }
  function simOpts(extra) {
    return Object.assign({ away: cur.away, home: cur.home, out: [...outSet], minutes: teamMinutes([cur.away, cur.home]), neutral: $("neutralChk").checked, basis,
      rest: { away: $("restAway").value, home: $("restHome").value } }, extra);
  }
  function newGame(s) {
    pause();
    seed = s;
    $("seedLbl").textContent = seed;
    game = NBASim.simulateGame(model, simOpts({ seed, log: true }));
    // elapsed game seconds for every event (for the flow chart)
    for (const e of game.events) e.el = e.q <= 4 ? (e.q - 1) * 720 + (720 - e.t) : 2880 + (e.q - 5) * 300 + (300 - e.t);
    game.len = 2880 + game.ot * 300;
    addWinProb(game);
    idx = -1;
    $("finalBox").classList.add("hidden");
    drawCourtBase();
    resetBoard();
    $("btnPlay").textContent = "▶ Play";
  }

  function resetBoard() {
    setRow("rowAway", cur.away, 0); setRow("rowHome", cur.home, 0);
    $("rowAway").classList.remove("has-ball", "trail"); $("rowHome").classList.remove("has-ball", "trail");
    $("qtr").textContent = "1ST"; $("clock").textContent = "12:00";
    $("lead").textContent = "TIP-OFF"; $("run").textContent = ""; $("poss").textContent = "";
    $("restTag").textContent = [[cur.away, $("restAway").value], [cur.home, $("restHome").value]].filter((x) => x[1] === "b2b").map((x) => `${x[0]} B2B`).join(" · ");
    $("pType").textContent = ""; $("pType").className = "ptype mono";
    const ta = model.teams[cur.away], th = model.teams[cur.home];
    $("pDesc").textContent = `${ta.name} (${ta.record}) at ${th.name} (${th.record}). Press play to start.`;
    $("playerBadge").textContent = ""; $("playerBadge").style.visibility = "hidden"; $("possBox").textContent = "PLAY –";
    renderOnCourt(game.events[0], liveBox(-1));
    renderLine(-1);
    drawFlow(-1);
    drawWP(-1);
  }
  function setRow(id, abbr, pts) {
    const r = $(id);
    r.querySelector(".abbr").textContent = abbr;
    r.querySelector(".pts").textContent = pts;
    r.querySelector(".bar").style.background = col(abbr);
  }

  function play() {
    if (!game) return;
    if (idx >= game.events.length - 1) newGame(seed);
    playing = true; $("btnPlay").textContent = "❚❚ Pause";
    tick();
  }
  function pause() { playing = false; clearTimeout(timer); $("btnPlay").textContent = "▶ Play"; }
  function tick() {
    if (!playing) return;
    if (!step()) { pause(); return; }
    const e = game.events[idx];
    const big = (e.kind === "3" && e.made) || e.dunk && e.made || e.kind === "endq" || e.and1 || e.blk || e.stl;
    timer = setTimeout(tick, (big ? 1900 : 1150) / speed);
  }
  function step() {
    if (idx >= game.events.length - 1) { showFinal(); return false; }
    idx++;
    show(idx, true);
    if (idx === game.events.length - 1) setTimeout(showFinal, 700 / speed);
    return true;
  }

  const ordinal = (n) => ["", "1ST", "2ND", "3RD", "4TH"][n] || n + "TH";
  const qName = (q) => (q <= 4 ? ordinal(q) : q === 5 ? "OT" : `${q - 4}OT`);
  function clockStr(t) {
    if (t < 60 && t > 0) return t.toFixed(1);
    const s = Math.ceil(t - 1e-6);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  const nm = (id) => (players[id] ? players[id].short : "?");
  const teamOf = (side) => (side === 0 ? cur.away : cur.home);

  function describe(e) {
    const p = nm(e.pid);
    if (e.kind === "tip") return { label: "TIP-OFF", cls: "big", desc: `${teamOf(e.side)} win the opening tip.` };
    if (e.kind === "endq") {
      const fin = e.q >= 4 && e.score[0] !== e.score[1];
      return { label: fin ? "FINAL" : `END OF ${qName(e.q)}`, cls: "big", desc: `${cur.away} ${e.score[0]} – ${cur.home} ${e.score[1]}` };
    }
    let desc = "", label = "", cls = "";
    const rebTxt = () => {
      if (!e.reb) return "";
      if (!e.reb.who) return ` ${teamOf(e.reb.side)} team rebound.`;
      return ` ${e.reb.off ? "Offensive" : "Defensive"} rebound ${nm(e.reb.who)}.`;
    };
    if (e.kind === "to") {
      label = e.stl ? "STEAL" : "TURNOVER"; cls = "to";
      desc = e.stl ? `${nm(e.stl)} steals it from ${p}.` : `${p} turnover (${["bad pass", "lost ball", "travel", "offensive foul", "out of bounds"][Math.floor(((+e.t * 7) % 5))]}).`;
    } else if (e.kind === "ft" || e.kind === "foul") {
      label = `FREE THROWS ${e.ftm}/${e.fta}`; cls = e.ftm === e.fta ? "made" : "miss";
      desc = `${e.kind === "foul" ? "Intentional foul" : "Shooting foul"} on ${nm(e.by)}. ${p} makes ${e.ftm} of ${e.fta}.` + rebTxt();
    } else {
      const three = e.kind === "3";
      let shot;
      if (three) shot = e.dist >= 30 ? `${e.dist}-ft deep three` : Math.abs(e.y) > 21.5 && e.x < 9 ? "corner three" : `${e.dist}-ft ${e.style < 0.4 ? "pullup three" : e.style < 0.55 ? "step-back three" : "three"}`;
      else if (e.zone === "rim") shot = e.dunk ? (e.putback ? "putback dunk" : e.style < 0.3 ? "alley-oop dunk" : "dunk") : e.putback ? "putback layup" : e.style < 0.45 ? "driving layup" : e.style < 0.65 ? "layup" : e.style < 0.85 ? "finger roll" : "tip shot";
      else shot = `${e.dist}-ft ${e.style < 0.35 ? "pullup jumper" : e.style < 0.55 ? "floater" : e.style < 0.7 ? "turnaround jumper" : e.style < 0.85 ? "step-back jumper" : "hook shot"}`;
      if (e.made) {
        label = (three ? "3-POINTER" : e.dunk ? "DUNK" : "2-POINTER") + (e.and1 ? " · AND-ONE" : "");
        cls = three || e.dunk || e.and1 ? "big" : "made";
        desc = `${p} ${shot}` + (e.def ? ` over ${nm(e.def)}` : "") + (e.ast ? ` (assist ${nm(e.ast)})` : "") + ".";
        if (e.and1) desc += ` Fouled by ${nm(e.by)} — ${e.ftm ? "makes" : "misses"} the free throw.` + (e.ftm ? "" : rebTxt());
      } else {
        label = e.blk ? "BLOCKED" : three ? "MISSED 3" : "MISSED 2"; cls = e.blk ? "to" : "miss";
        desc = e.blk ? `${nm(e.blk)} blocks ${p}'s ${shot}.` : `${p} misses a ${shot}` + (e.def ? `, ${nm(e.def)} defending.` : ".");
        desc += rebTxt();
      }
    }
    return { label, cls, desc };
  }

  function liveBox(i) {
    const b = {};
    const g = (id) => b[id] || (b[id] = { pts: 0, reb: 0, ast: 0 });
    for (let k = 0; k <= i; k++) {
      const e = game.events[k];
      if (e.kind === "2" || e.kind === "3") { if (e.made) g(e.pid).pts += +e.kind; if (e.ast) g(e.ast).ast++; }
      if (e.ftm) g(e.pid).pts += e.ftm;
      if (e.reb && e.reb.who) g(e.reb.who).reb++;
    }
    return b;
  }
  function scoringRun(i) {
    let a = 0, h = 0;
    for (let k = i; k >= 0; k--) {
      const e = game.events[k], prev = k > 0 ? game.events[k - 1].score : [0, 0];
      const da = e.score[0] - prev[0], dh = e.score[1] - prev[1];
      if (da && h || dh && a) break;
      a += da; h += dh;
    }
    if (a >= 7) return `${cur.away} ${a}-0 RUN`;
    if (h >= 7) return `${cur.home} ${h}-0 RUN`;
    return "";
  }

  function show(i, animate) {
    const e = game.events[i];
    const sc = e.score;
    setRow("rowAway", cur.away, sc[0]); setRow("rowHome", cur.home, sc[1]);
    const ballSide = e.kind === "endq" ? -1 : e.side;
    $("rowAway").classList.toggle("has-ball", ballSide === 0);
    $("rowHome").classList.toggle("has-ball", ballSide === 1);
    $("rowAway").classList.toggle("trail", sc[0] < sc[1]);
    $("rowHome").classList.toggle("trail", sc[1] < sc[0]);
    $("qtr").textContent = qName(e.q); $("clock").textContent = clockStr(e.t);
    const diff = sc[0] - sc[1];
    $("lead").textContent = diff === 0 ? "TIED" : `${diff > 0 ? cur.away : cur.home} +${Math.abs(diff)}`;
    $("run").textContent = scoringRun(i);
    $("poss").innerHTML = ballSide >= 0 ? `<span style="color:${col(teamOf(ballSide))}">●</span> ${teamOf(ballSide)} BALL` : "";
    const d = describe(e);
    $("pType").textContent = d.label; $("pType").className = "ptype mono " + d.cls;
    $("pDesc").textContent = d.desc;
    const who = e.kind === "to" && e.stl ? e.stl : e.blk ? e.blk : e.pid;
    const wteam = who ? players[who] && players[who].team : teamOf(e.side);
    const initials = who && players[who] ? players[who].name.split(/[ .'-]+/).filter(Boolean).map((s) => s[0]).join("").slice(0, 3) : (wteam || "").slice(0, 3);
    $("playerBadge").textContent = e.kind === "endq" ? "" : initials;
    $("playerBadge").style.visibility = e.kind === "endq" ? "hidden" : "";
    $("playerBadge").style.borderColor = wteam ? col(wteam) : "";
    $("playerBadge").style.color = wteam ? col(wteam) : "";
    $("possBox").textContent = `PLAY ${i + 1} / ${game.events.length}\n${qName(e.q)} QUARTER · ${clockStr(e.t)} LEFT`;
    renderOnCourt(e, liveBox(i), e.pid);
    renderLine(i);
    drawFlow(i);
    drawWP(i);
    drawEvent(i, animate);
  }

  function renderOnCourt(e, lb, act) {
    if (!e || !e.on) { $("onCourt").innerHTML = ""; return; }
    const block = (s) => `<h5 style="color:${col(teamOf(s))}">${teamOf(s)} ON COURT</h5><div class="hd"><span></span><span>PTS</span><span>REB</span><span>AST</span></div>` +
      e.on[s].map((id) => { const b = lb[id] || { pts: 0, reb: 0, ast: 0 }; return `<div class="${id === act ? "act" : ""}"><span>${nm(id)}</span><span>${b.pts}</span><span>${b.reb}</span><span>${b.ast}</span></div>`; }).join("");
    $("onCourt").innerHTML = block(0) + block(1);
  }

  function renderLine(i) {
    const q = { away: [], home: [] };
    let prev = [0, 0], lastQ = 1;
    for (let k = 0; k <= i && k < game.events.length; k++) {
      const e = game.events[k], qi = e.q - 1;
      q.away[qi] = (q.away[qi] || 0) + e.score[0] - prev[0];
      q.home[qi] = (q.home[qi] || 0) + e.score[1] - prev[1];
      prev = e.score; lastQ = e.q;
    }
    const nq = Math.max(4, i >= 0 ? lastQ : 1);
    const heads = []; for (let k = 1; k <= nq; k++) heads.push(k <= 4 ? k : k === 5 ? "OT" : `${k - 4}OT`);
    const head = `<tr><th></th>${heads.map((x) => `<th>${x}</th>`).join("")}<th>T</th></tr>`;
    const row = (s, t) => `<tr><td style="color:${col(t)}">${t}</td>${heads.map((_, k) => `<td>${k + 1 <= lastQ && i >= 0 ? q[s][k] || 0 : "-"}</td>`).join("")}<td><b>${prev[s === "away" ? 0 : 1]}</b></td></tr>`;
    $("lineScore").innerHTML = head + row("away", cur.away) + row("home", cur.home);
  }

  // ---------------- court ----------------
  const S = 10; // px per foot
  function drawCourtBase() {
    const svg = $("court");
    const L = (x1, y1, x2, y2) => `<line x1="${x1 * S}" y1="${y1 * S}" x2="${x2 * S}" y2="${y2 * S}"/>`;
    let h = `<defs><linearGradient id="wood" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="#3a2614"/><stop offset=".5" stop-color="#46301a"/><stop offset="1" stop-color="#3a2614"/></linearGradient>
      <pattern id="planks" width="940" height="20" patternUnits="userSpaceOnUse"><rect width="940" height="20" fill="url(#wood)"/><line x1="0" y1="19.5" x2="940" y2="19.5" stroke="#000" stroke-opacity=".18"/></pattern></defs>`;
    h += `<rect x="0" y="0" width="940" height="500" fill="url(#planks)"/>`;
    // paint, tinted by the team attacking that basket in the first half (away attacks right)
    h += `<rect x="0" y="${17 * S}" width="${19 * S}" height="${16 * S}" fill="${col(cur.home)}" opacity=".28"/>`;
    h += `<rect x="${75 * S}" y="${17 * S}" width="${19 * S}" height="${16 * S}" fill="${col(cur.away)}" opacity=".28"/>`;
    h += `<circle cx="470" cy="250" r="${6 * S}" fill="${col(cur.home)}" opacity=".18"/>`;
    h += `<g stroke="#f3e9dc" stroke-opacity=".55" stroke-width="2" fill="none">`;
    h += `<rect x="1" y="1" width="938" height="498"/>` + L(47, 0, 47, 50);
    h += `<circle cx="470" cy="250" r="${6 * S}"/><circle cx="470" cy="250" r="${2 * S}"/>`;
    for (const side of [0, 1]) {
      const bx = side ? 88.75 : 5.25, dir = side ? -1 : 1, base = side ? 94 : 0, ft = base + dir * 19;
      h += `<rect x="${Math.min(base, ft) * S}" y="${17 * S}" width="${19 * S}" height="${16 * S}"/>`;
      h += `<path d="M ${ft * S} ${19 * S} A ${6 * S} ${6 * S} 0 0 ${side ? 0 : 1} ${ft * S} ${31 * S}"/>`;
      h += `<path d="M ${ft * S} ${19 * S} A ${6 * S} ${6 * S} 0 0 ${side ? 1 : 0} ${ft * S} ${31 * S}" stroke-dasharray="6 6"/>`;
      const cx = base + dir * 14; // three-point line: corners then arc
      h += L(base, 3, cx, 3) + L(base, 47, cx, 47);
      h += `<path d="M ${cx * S} ${3 * S} A ${23.75 * S} ${23.75 * S} 0 0 ${side ? 0 : 1} ${cx * S} ${47 * S}"/>`;
      h += `<path d="M ${(bx) * S} ${21 * S} A ${4 * S} ${4 * S} 0 0 ${side ? 0 : 1} ${bx * S} ${29 * S}" stroke-opacity=".35"/>`;
      h += L(base + dir * 4, 22, base + dir * 4, 28);
    }
    h += `</g>`;
    for (const side of [0, 1]) {
      const bx = side ? 88.75 : 5.25;
      h += `<circle cx="${bx * S}" cy="250" r="${0.75 * S}" fill="none" stroke="#ff7a2f" stroke-width="3"/>`;
    }
    h += `<text x="470" y="262" fill="#f3e9dc" opacity=".35" font-family="monospace" font-size="34" font-weight="700" text-anchor="middle">${cur.home}</text>`;
    h += `<g id="shots"></g><g id="dyn"></g>`;
    svg.innerHTML = h;
  }
  const attacksRight = (side, q) => (side === 0) === (q <= 2);
  function spot(e) { // event -> court px
    const right = attacksRight(e.side, e.q);
    let x, y;
    if (e.kind === "ft" || e.kind === "foul") { x = 15; y = 0; }
    else if (e.kind === "to") { x = 18 + ((e.t * 13) % 22); y = ((e.t * 31) % 36) - 18; }
    else { x = e.x; y = e.y; }
    const cx = right ? 88.75 - x : 5.25 + x;
    return [cx * S, (25 + (right ? y : -y)) * S, right];
  }
  function marker(e) {
    if (e.kind !== "2" && e.kind !== "3") return "";
    const [x, y] = spot(e), c = col(teamOf(e.side));
    return e.made
      ? `<circle cx="${x}" cy="${y}" r="7" fill="${c}" stroke="#0b0f14" stroke-width="1.5" opacity=".9"/>`
      : `<g stroke="${c}" stroke-width="2.5" opacity=".75"><line x1="${x - 5}" y1="${y - 5}" x2="${x + 5}" y2="${y + 5}"/><line x1="${x - 5}" y1="${y + 5}" x2="${x + 5}" y2="${y - 5}"/></g>`;
  }
  function drawEvent(i, animate) {
    const e = game.events[i];
    // shot chart for the current quarter
    let sh = "";
    for (let k = 0; k < i; k++) if (game.events[k].q === e.q) sh += marker(game.events[k]);
    $("shots").innerHTML = sh;
    const g = $("dyn");
    if (e.kind === "tip" || e.kind === "endq") {
      g.innerHTML = e.kind === "tip" ? `<circle cx="470" cy="250" r="9" fill="#ff8a3d" stroke="#5a2a0a" stroke-width="2"/>` : "";
      if (e.kind === "endq") $("shots").innerHTML = sh + marker(e);
      return;
    }
    const [x, y, right] = spot(e);
    const hx = (right ? 88.75 : 5.25) * S, hy = 250;
    const c = col(teamOf(e.side));
    let h = "";
    const label = nm(e.pid);
    if (e.kind === "to") {
      h += `<g stroke="#ef5b5b" stroke-width="4"><line x1="${x - 10}" y1="${y - 10}" x2="${x + 10}" y2="${y + 10}"/><line x1="${x - 10}" y1="${y + 10}" x2="${x + 10}" y2="${y - 10}"/></g>`;
      h += `<text x="${x}" y="${y - 16}" fill="#fff" font-family="monospace" font-size="15" text-anchor="middle">${e.stl ? nm(e.stl) + " STEAL" : label}</text>`;
      g.innerHTML = h;
      return;
    }
    const apex = Math.min(y, hy) - (e.kind === "3" ? 90 : e.zone === "rim" ? 25 : 60);
    h += `<circle cx="${x}" cy="${y}" r="11" fill="none" stroke="${c}" stroke-width="2.5"/>`;
    h += `<text x="${x}" y="${y > 60 ? y - 18 : y + 30}" fill="#fff" font-family="monospace" font-size="15" font-weight="700" text-anchor="middle" paint-order="stroke" stroke="#000" stroke-width="3">${label}</text>`;
    h += `<path id="trail" d="M ${x} ${y} Q ${(x + hx) / 2} ${apex} ${hx} ${hy}" stroke="#fff" stroke-opacity=".35" stroke-width="2" fill="none" stroke-dasharray="4 5"/>`;
    const madeShot = (e.kind === "2" || e.kind === "3") ? e.made : e.ftm > 0;
    if (madeShot) h += `<circle id="flash" cx="${hx}" cy="${hy}" r="10" fill="none" stroke="${e.kind === "3" || e.dunk ? "#ff8a3d" : "#3ecf8e"}" stroke-width="4" opacity="0"/>`;
    h += `<g id="ball"><circle r="8" fill="#ff8a3d" stroke="#5a2a0a" stroke-width="2"/></g>`;
    g.innerHTML = h;
    const ball = $("ball"), path = $("trail"), flash = $("flash");
    const len = path.getTotalLength();
    const dur = animate ? 700 / speed : 0;
    const t0 = performance.now();
    const bounce = !madeShot ? [(Math.random() - 0.5) * 120, (Math.random() - 0.5) * 140] : null;
    function frame(t) {
      const k = dur ? Math.min(1, (t - t0) / dur) : 1;
      const ee = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
      const pt = path.getPointAtLength(len * ee);
      ball.setAttribute("transform", `translate(${pt.x},${pt.y})`);
      if (k < 1) requestAnimationFrame(frame);
      else if (flash) { flash.setAttribute("opacity", "1"); flash.setAttribute("r", "22"); }
      else if (bounce) ball.setAttribute("transform", `translate(${hx + (right ? -1 : 1) * Math.abs(bounce[0]) * 0.6},${hy + bounce[1]})`);
    }
    requestAnimationFrame(frame);
  }

  // ---------------- game flow ----------------
  function drawFlow(i) {
    const W = 1000, H = 70, mid = H / 2, len = game.len;
    let maxAbs = 10;
    for (const e of game.events) maxAbs = Math.max(maxAbs, Math.abs(e.score[0] - e.score[1]));
    const X = (el) => (el / len) * W, Y = (m) => mid - (m / maxAbs) * (mid - 6);
    let h = "";
    for (let q = 1; q * 720 < len; q++) { const xq = q <= 4 ? X(q * 720) : X(2880 + (q - 4) * 300); if (xq < W) h += `<line x1="${xq}" x2="${xq}" y1="0" y2="${H}" stroke="#1d2a38"/>`; }
    h += `<line x1="0" x2="${W}" y1="${mid}" y2="${mid}" stroke="#2a3a4c"/>`;
    h += `<text x="6" y="13" fill="${col(cur.away)}" font-family="monospace" font-size="11">${cur.away} LEADS</text><text x="6" y="${H - 5}" fill="${col(cur.home)}" font-family="monospace" font-size="11">${cur.home} LEADS</text>`;
    if (i >= 0) {
      let pts = `0,${mid}`;
      for (let k = 0; k <= i; k++) { const e = game.events[k]; pts += ` ${X(e.el).toFixed(1)},${Y(e.score[0] - e.score[1]).toFixed(1)}`; }
      const lastX = X(game.events[i].el);
      h += `<clipPath id="ca"><rect x="0" y="0" width="${W}" height="${mid}"/></clipPath><clipPath id="ch"><rect x="0" y="${mid}" width="${W}" height="${mid}"/></clipPath>`;
      h += `<polygon points="${pts} ${lastX},${mid}" fill="${col(cur.away)}" opacity=".35" clip-path="url(#ca)"/>`;
      h += `<polygon points="${pts} ${lastX},${mid}" fill="${col(cur.home)}" opacity=".35" clip-path="url(#ch)"/>`;
      h += `<polyline points="${pts}" fill="none" stroke="#e8eef5" stroke-width="1.5" stroke-opacity=".8"/>`;
      h += `<circle cx="${lastX}" cy="${Y(game.events[i].score[0] - game.events[i].score[1])}" r="3.5" fill="#ff8a3d"/>`;
    }
    $("flow").innerHTML = h;
  }

  // ---------------- win probability ----------------
  /* Home win chance from the margin, time left and the pre-game edge: the margin still to come is roughly normal,
     with mean = pre-game expected margin x share of the game left and SD = full-game SD x sqrt(share left).
     The pre-game edge and SD come from 400 quick simulations of this matchup with the same settings. */
  const wpCache = {};
  function wpParams() {
    const o = simOpts({ seed: 777 });
    const key = JSON.stringify([o.away, o.home, o.out.slice().sort(), o.minutes, o.neutral, o.rest, o.basis]);
    if (!wpCache[key]) {
      const a = NBASim.simulateMany(model, o, 400);
      const m = Array.from(a.home, (h, i) => h - a.away[i]), mu = meanOf(m);
      wpCache[key] = { mu, sd: Math.max(6, Math.sqrt(meanOf(m.map((x) => (x - mu) ** 2)))) };
    }
    return wpCache[key];
  }
  function normCdf(z) { // Abramowitz-Stegun
    const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? 1 - p : p;
  }
  function addWinProb(g) {
    const { mu, sd } = wpParams();
    for (const e of g.events) {
      const left = e.q <= 4 ? (4 - e.q) * 720 + e.t : e.t; // seconds left in regulation, or in this overtime
      const share = left / 2880, margin = e.score[1] - e.score[0];
      if (e.kind === "endq" && e.q >= 4 && margin !== 0) { e.wp = margin > 0 ? 1 : 0; continue; }
      if (share <= 0) { e.wp = margin > 0 ? 1 : margin < 0 ? 0 : 0.5; continue; }
      e.wp = normCdf((margin + mu * share) / (sd * Math.sqrt(share)));
    }
    g.wp0 = normCdf(mu / sd);
  }
  function drawWP(i) {
    const W = 1000, H = 90, top = 8, bot = 8, X = (el) => (el / game.len) * W, Y = (p) => top + (1 - p) * (H - top - bot); // top = away wins
    let h = "";
    for (let q = 1; q * 720 < game.len; q++) { const xq = q <= 4 ? X(q * 720) : X(2880 + (q - 4) * 300); if (xq < W) h += `<line x1="${xq}" x2="${xq}" y1="0" y2="${H}" stroke="#1d2a38"/>`; }
    for (const g of [0.25, 0.75]) h += `<line x1="0" x2="${W}" y1="${Y(g)}" y2="${Y(g)}" stroke="#16212d" stroke-dasharray="3 5"/>`;
    h += `<line x1="0" x2="${W}" y1="${Y(0.5)}" y2="${Y(0.5)}" stroke="#2a3a4c"/>`;
    h += `<text x="6" y="17" fill="${col(cur.away)}" font-family="monospace" font-size="11">${cur.away} WIN %</text><text x="6" y="${H - 12}" fill="${col(cur.home)}" font-family="monospace" font-size="11">${cur.home} WIN %</text>`;
    let pts = `0,${Y(game.wp0).toFixed(1)}`, last = game.wp0, lastX = 0;
    for (let k = 0; k <= i; k++) { const e = game.events[k]; lastX = X(e.el); last = e.wp; pts += ` ${lastX.toFixed(1)},${Y(e.wp).toFixed(1)}`; }
    const mid = Y(0.5);
    h += `<clipPath id="wa"><rect x="0" y="0" width="${W}" height="${mid}"/></clipPath><clipPath id="wh"><rect x="0" y="${mid}" width="${W}" height="${H - mid}"/></clipPath>`;
    h += `<polygon points="0,${mid} ${pts} ${lastX},${mid}" fill="${col(cur.away)}" opacity=".3" clip-path="url(#wa)"/>`;
    h += `<polygon points="0,${mid} ${pts} ${lastX},${mid}" fill="${col(cur.home)}" opacity=".3" clip-path="url(#wh)"/>`;
    h += `<polyline points="${pts}" fill="none" stroke="#e8eef5" stroke-width="1.6"/>`;
    h += `<circle cx="${lastX}" cy="${Y(last)}" r="3.5" fill="#ff8a3d"/>`;
    $("wpChart").innerHTML = h;
    const lead = last >= 0.5 ? [cur.home, last] : [cur.away, 1 - last];
    $("wpTag").innerHTML = `<span style="color:${col(lead[0])}">${lead[0]}</span> ${lead[1] >= 0.995 && lead[1] < 1 ? ">99" : Math.round(lead[1] * 100)}% WIN`;
  }

  // ---------------- final box ----------------
  function showFinal() {
    if (!game) return;
    const first = game.events[0].on;
    const mmss = (s) => { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
    const side = (s) => {
      const t = teamOf(s);
      const ps = Object.values(game.box).filter((b) => b.side === s && b.sec > 0);
      const st = first[s];
      ps.sort((a, b) => (st.includes(b.id) - st.includes(a.id)) || b.sec - a.sec);
      const tot = { sec: 0, pts: 0, oreb: 0, dreb: 0, ast: 0, stl: 0, blk: 0, tov: 0, fg3m: 0, fg3a: 0, fgm: 0, fga: 0, ftm: 0, fta: 0, pf: 0 };
      const rows = ps.map((b) => {
        for (const k in tot) tot[k] += b[k];
        return `<tr class="${st.includes(b.id) ? "" : "bench"}"><td><span class="pl" data-pid="${b.id}" data-key="${sgpKey()}">${b.name}</span><span class="pos">${b.pos}</span></td><td>${mmss(b.sec)}</td><td><b>${b.pts}</b></td><td>${b.oreb + b.dreb}</td><td>${b.ast}</td><td>${b.stl}</td><td>${b.blk}</td><td>${b.tov}</td><td>${b.fgm}-${b.fga}</td><td>${b.fg3m}-${b.fg3a}</td><td>${b.ftm}-${b.fta}</td><td>${b.pf}</td><td>${b.pm > 0 ? "+" : ""}${b.pm}</td></tr>`;
      }).join("");
      const pct = (m, a) => (a ? ` (${((m / a) * 100).toFixed(0)}%)` : "");
      return `<h4 style="color:${col(t)}">${model.teams[t].name.toUpperCase()}</h4><table><tr><th>PLAYER</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>STL</th><th>BLK</th><th>TO</th><th>FG</th><th>3PT</th><th>FT</th><th>PF</th><th>+/-</th></tr>${rows}
        <tr class="tot"><td>TEAM</td><td></td><td>${tot.pts}</td><td>${tot.oreb + tot.dreb}</td><td>${tot.ast}</td><td>${tot.stl}</td><td>${tot.blk}</td><td>${tot.tov}</td><td>${tot.fgm}-${tot.fga}${pct(tot.fgm, tot.fga)}</td><td>${tot.fg3m}-${tot.fg3a}${pct(tot.fg3m, tot.fg3a)}</td><td>${tot.ftm}-${tot.fta}</td><td>${tot.pf}</td><td></td></tr></table>`;
    };
    $("finalBox").innerHTML = `<h2>FINAL${game.ot ? (game.ot > 1 ? ` / ${game.ot}OT` : " / OT") : ""} · ${cur.away} ${game.score.away} – ${cur.home} ${game.score.home}</h2>
      <div class="boxgrid"><div>${side(0)}</div><div>${side(1)}</div></div>`;
    $("finalBox").classList.remove("hidden");
  }

  // ---------------- projections ----------------
  function runProjections() {
    if (!model) return;
    const n = +$("nSel").value;
    const opts = simOpts({ seed: 12345 });
    $("btnRun").disabled = true; $("prog").style.width = "0%";
    $("runInfo").textContent = `simulating ${n.toLocaleString()} games…`;
    const t0 = performance.now();
    const finish = (res) => {
      calRes(res);
      projResult = res; projStale = false; $("btnRun").disabled = false; $("prog").style.width = "100%";
      $("runInfo").textContent = `${res.n.toLocaleString()} games in ${((performance.now() - t0) / 1000).toFixed(1)}s`;
      renderProjections();
    };
    try {
      if (!worker) { worker = new Worker("js/worker.js" + VQ); worker.postMessage({ model }); }
      worker.onmessage = (e) => {
        if (e.data.progress != null) $("prog").style.width = (e.data.progress * 100).toFixed(0) + "%";
        if (e.data.done) finish(e.data.result);
      };
      worker.postMessage({ run: true, opts, n });
    } catch (err) { // no workers (e.g. file://): run on the main thread
      setTimeout(() => finish(NBASim.summarize(NBASim.simulateMany(model, opts, n))), 30);
    }
  }

  const pct = (x) => (x * 100).toFixed(1) + "%";
  function american(p) {
    if (p <= 0 || p >= 1) return "–";
    return p >= 0.5 ? String(Math.round((-100 * p) / (1 - p))) : "+" + Math.round((100 * (1 - p)) / p);
  }
  const quant = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(q * arr.length))];
  const meanOf = (arr) => { let s = 0; for (const x of arr) s += x; return s / arr.length; };
  function rawOver(sorted, line) { // P(x > line), straight from the simulations
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= line) lo = m + 1; else hi = m; }
    return (sorted.length - lo) / sorted.length;
  }
  function rawUnder(sorted, line) { // P(x < line)
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < line) lo = m + 1; else hi = m; }
    return lo / sorted.length;
  }
  /* Prop calibration. Graded against real results, the sim's player props lean too hard: when it said ~72% they hit
     ~66%. The nightly tracker fits a factor per stat (model.league.prop_cal, e.g. pts 0.73) and the chance of the
     side it likes is pulled toward 50% in log-odds: p' = 1 / (1 + ((1-p)/p)^B). Pushes stay as simulated. A stat
     with no factor (steals, blocks, double-doubles, game lines) is left alone. */
  const calOf = new WeakMap();
  const PROP_CAL_COMBO = { pr: ["pts", "reb"], pa: ["pts", "ast"], ra: ["reb", "ast"] };
  function calRes(res) {
    const C = (model && model.league && model.league.prop_cal) || null;
    if (!C || !res || !res.players) return res;
    res.propCal = C; // the parlay pricer (sgp.js) applies the same factors per leg
    const B = (k) => C[k] != null ? C[k] : PROP_CAL_COMBO[k] ? (C.pra != null ? C.pra : PROP_CAL_COMBO[k].reduce((a, x) => a + (C[x] || 1), 0) / 2) : null;
    for (const p of Object.values(res.players)) for (const k in p.d) { const b = B(k); if (b != null && b !== 1) calOf.set(p.d[k], b); }
    return res;
  }
  function calPair(sorted, o, u) {
    const b = calOf.get(sorted), t = o + u;
    if (!b || t <= 0 || o <= 0 || u <= 0) return [o, u];
    const s = o / t, s2 = 1 / (1 + Math.pow((1 - s) / s, b));
    return [s2 * t, (1 - s2) * t];
  }
  const pOver = (sorted, line) => calPair(sorted, rawOver(sorted, line), rawUnder(sorted, line))[0];
  const pUnder = (sorted, line) => calPair(sorted, rawOver(sorted, line), rawUnder(sorted, line))[1];
  const num = (v) => (v === "" || v == null || isNaN(+v) ? null : +v);

  function renderProjections() {
    setTimeout(renderGamePicks, 0);
    const r = projResult, n = r.n, A = cur.away, H = cur.home;
    const margin = Array.from(r.home, (h, i) => h - r.away[i]);
    const total = Array.from(r.home, (h, i) => h + r.away[i]);
    const total1h = Array.from(r.home1h, (h, i) => h + r.away1h[i]);
    const pH = r.wins.home / n, pA = 1 - pH;
    const sortedTotal = [...total].sort((a, b) => a - b);
    const sortedMargin = [...margin].sort((a, b) => a - b);
    const cards = [
      [`${A} win`, both(pct(pA), inTen(pA)), both(`fair ${american(pA)}`, plainPay(pA))],
      [`${H} win`, both(pct(pH), inTen(pH)), both(`fair ${american(pH)}`, plainPay(pH))],
      ["Avg score", `${meanOf(r.away).toFixed(1)}–${meanOf(r.home).toFixed(1)}`, `${A}–${H}`],
      ["Fair spread", `${H} ${fmtLine(-quant(sortedMargin, 0.5))}`, `mean margin ${meanOf(margin) > 0 ? H : A} by ${Math.abs(meanOf(margin)).toFixed(1)}`],
      ["Avg total", meanOf(total).toFixed(1), `median ${quant(sortedTotal, 0.5)} · 1H ${meanOf(total1h).toFixed(1)}`],
      ["Overtime", pct(r.ot / n), `${r.ot.toLocaleString()} of ${n.toLocaleString()} games`],
    ];
    const rA = $("restAway").value, rH = $("restHome").value;
    if (rA !== "1" || rH !== "1") {
      const R = model.league.rest || {}, edge = (R[rH] || 0) - (R[rA] || 0);
      cards.push(["Rest", `${REST_LBL[rA]} / ${REST_LBL[rH]}`, `${A} / ${H} · worth ${edge >= 0 ? H : A} ~${Math.abs(edge).toFixed(1)} pts (built in)`]);
    }
    const sp = num($("mSpread").value), tl = num($("mTotal").value);
    if (sp != null) {
      const cover = margin.filter((m) => m + sp > 0).length / n, push = margin.filter((m) => m + sp === 0).length / n;
      cards.push([`${H} ${fmtLine(sp)}`, pct(cover), `cover · ${A} ${fmtLine(-sp)} ${pct(1 - cover - push)}${push ? ` · push ${pct(push)}` : ""}`]);
    }
    if (tl != null) {
      const o = total.filter((t) => t > tl).length / n, u = total.filter((t) => t < tl).length / n;
      cards.push([`Over ${tl}`, pct(o), `under ${pct(u)} · fair over ${american(o)}`]);
    }
    $("gameCards").innerHTML = cards.map(([k, v, s]) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join("");
    $("marginTitle").textContent = `${H} margin distribution`;
    const mc = Math.round(meanOf(margin)), tc = Math.round(meanOf(total));
    hist($("marginChart"), margin, mc - 36, mc + 36, 1, sp != null ? -sp : null, 6, sp != null ? `${H} ${fmtLine(sp)}` : "");
    hist($("totalChart"), total, tc - 56, tc + 56, 2, tl, 10, tl != null ? `o/u ${tl}` : "");
    $("teamFilter").innerHTML = `<option value="">Both</option><option>${A}</option><option>${H}</option>`;
    $("projOut").classList.remove("hidden");
    renderProps();
    sgpFillPlayers();
    renderSgp();
    renderSlip();
    renderGameLadder();
    renderH2H();
  }
  const fmtLine = (x) => (x > 0 ? "+" + x : x === 0 ? "PK" : String(x));

  function hist(svg, data, lo, hi, bw0, mark, tickEvery, markLabel) {
    const W = 600, Hh = 200, pad = 22, bins = Math.ceil((hi - lo + 1) / bw0), counts = new Array(bins).fill(0);
    for (const x of data) if (x >= lo && x <= hi) counts[Math.floor((x - lo) / bw0)]++;
    const max = Math.max(...counts, 1), bw = (W - 2 * pad) / bins;
    let h = "";
    counts.forEach((c, i) => {
      const bh = (c / max) * (Hh - 2 * pad), x = pad + i * bw;
      const v = lo + i * bw0;
      const color = mark != null && v > mark ? "#3ecf8e" : "#4aa3ff";
      h += `<rect x="${x + 0.5}" y="${Hh - pad - bh}" width="${Math.max(1, bw - 1)}" height="${bh}" fill="${color}" opacity=".8"><title>${bw0 > 1 ? `${v}–${v + bw0 - 1}` : v}: ${(c / data.length * 100).toFixed(1)}%</title></rect>`;
    });
    for (let v = Math.ceil(lo / tickEvery) * tickEvery; v <= hi; v += tickEvery) h += `<text x="${pad + ((v - lo) / bw0 + 0.5) * bw}" y="${Hh - 5}" fill="#7d8ea1" font-size="11" font-family="monospace" text-anchor="middle">${v}</text>`;
    if (mark != null) {
      const x = pad + ((mark - lo) / bw0 + 0.5) * bw;
      h += `<line x1="${x}" x2="${x}" y1="${pad - 6}" y2="${Hh - pad}" stroke="#ff8a3d" stroke-dasharray="3 3"/><text x="${x + 4}" y="${pad}" fill="#ff8a3d" font-size="11" font-family="monospace">${markLabel}</text>`;
    }
    svg.innerHTML = h;
  }

  const MIN_MEAN = { pts: 2, reb: 1, ast: 0.5, fg3m: 0.2, pra: 3, pr: 3, pa: 2, ra: 1.5, stl: 0.2, blk: 0.15, stocks: 0.4, tov: 0.3, min: 4, dd: 0.004, td: 0.0005 };
  function propRows(k, tf) {
    return Object.values(projResult.players).filter((p) => !tf || p.team === tf)
      .map((p) => ({ p, d: p.d[k], m: meanOf(p.d[k]), min: meanOf(p.d.min) }))
      .filter((x) => x.min >= 3 && x.m >= MIN_MEAN[k]).sort((a, b) => b.m - a.m);
  }
  function renderProps() {
    if (!projResult) return;
    const k = $("statSel").value, tf = $("teamFilter").value;
    const rows = propRows(k, tf);
    const nameCell = (p) => `<td><span class="pl" data-pid="${p.id}" data-stat="${k}" data-key="${sgpKey()}">${p.name}</span><span class="pos">${p.pos}</span></td><td><span class="teamtag" style="background:${col(p.team)}"></span>${p.team}</td>`;
    const addBtns = (id, line, yn) => `<td><button class="add" data-id="${id}" data-side="o" data-line="${line}">${yn ? "Yes" : "O"}</button><button class="add" data-id="${id}" data-side="u" data-line="${line}">${yn ? "No" : "U"}</button></td>`;
    const wireAdd = (tbl) => tbl.querySelectorAll("button.add").forEach((b) => (b.onclick = () => {
      const inp = b.closest("tr").querySelector("input");
      addLeg(sgpKey(), { type: "prop", id: b.dataset.id, stat: k, side: b.dataset.side, line: inp ? +inp.value : +b.dataset.line });
    }));
    if (k === "dd" || k === "td") {
      $("propTable").innerHTML = `<tr><th>Player</th><th>Team</th><th>Avg min</th><th>Probability</th><th>Fair yes</th><th>Fair no</th><th>Parlay</th></tr>` +
        rows.map(({ p, m, min }) => `<tr>${nameCell(p)}<td>${min.toFixed(1)}</td><td>${pct(m)}</td><td>${american(m)}</td><td>${american(1 - m)}</td>${addBtns(p.id, 0.5, true)}</tr>`).join("");
      wireAdd($("propTable"));
      return;
    }
    $("propTable").innerHTML = `<tr><th>Player</th><th>Team</th><th class="adv">Avg min</th><th>Projection</th><th class="adv">Median</th><th class="adv">10th–90th</th><th>Line</th><th>${bookLabel()}</th><th class="simp">Model's pick</th><th class="adv">Over</th><th class="adv">Under</th><th class="adv">Fair over</th><th class="adv">Fair under</th><th>Parlay</th></tr>` +
      rows.map(({ p, d, m, min }) => {
        const key = p.id + "|" + k;
        const med = quant(d, 0.5);
        const user = lines[key] != null, bk = !user ? bookProp(p.id, k, $("dateSel").value) : null;
        const line = user ? lines[key] : bk ? bk.line : Math.floor(m) + 0.5;
        const o = pOver(d, line), u = pUnder(d, line);
        const oc = (user || bk) && o >= 0.56 ? "edge-hi" : "", uc = (user || bk) && u >= 0.56 ? "edge-lo" : "";
        return `<tr>${nameCell(p)}<td class="adv">${min.toFixed(1)}</td><td>${m.toFixed(1)}</td><td class="adv">${med}</td><td class="adv">${quant(d, 0.1)}–${quant(d, 0.9)}</td>
          <td><input data-key="${key}" type="number" step="0.5" value="${line}"></td><td>${bk ? `<span class="bookpx">O ${fmtAm(bk.o)} / U ${fmtAm(bk.u)}</span>` : `<span class="dim">${user ? "your line" : "not posted yet"}</span>`}</td><td class="simp">${pickLabel(o, u)}</td>
          <td class="adv ${oc}">${pct(o)}</td><td class="adv ${uc}">${pct(u)}</td><td class="adv">${american(o)}</td><td class="adv">${american(u)}</td>${addBtns(p.id, line, false)}</tr>`;
      }).join("");
    wireAdd($("propTable"));
    $("propTable").querySelectorAll("input").forEach((inp) => (inp.onchange = () => {
      if (inp.value === "") delete lines[inp.dataset.key]; else lines[inp.dataset.key] = +inp.value;
      renderProps();
      if (slate) renderSlateProps();
    }));
  }
  function downloadCsv() {
    if (!projResult) return;
    const stats = ["pts", "reb", "ast", "fg3m", "pra", "pr", "pa", "ra", "stl", "blk", "stocks", "tov", "min", "dd", "td"];
    const out = [["game", "player", "team", "stat", "mean", "median", "p10", "p90", "line", "over", "under", "fair_over", "fair_under"].join(",")];
    for (const k of stats) for (const { p, d, m } of propRows(k, "")) {
      const yn = k === "dd" || k === "td";
      const line = yn ? 0.5 : lines[p.id + "|" + k] != null ? lines[p.id + "|" + k] : Math.floor(m) + 0.5;
      const o = pOver(d, line), u = pUnder(d, line);
      out.push([`${cur.away}@${cur.home}`, `"${p.name}"`, p.team, k, m.toFixed(3), quant(d, 0.5), quant(d, 0.1), quant(d, 0.9), line, o.toFixed(4), u.toFixed(4), american(o), american(u)].join(","));
    }
    const blob = new Blob([out.join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `hardwood-sim_${cur.away}-at-${cur.home}_${projResult.n}sims.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------------- same-game parlay ----------------
  const sgpByGame = {}; // "AWAY@HOME" -> legs
  try { // keep the slip across page reloads (for a day and a half), so the Live tab can track it
    const sv = JSON.parse(localStorage.getItem("hw_slip") || "null");
    if (sv && Date.now() - sv.at < 36 * 3600e3) for (const k in sv.legs || {}) if (Array.isArray(sv.legs[k])) sgpByGame[k] = sv.legs[k];
  } catch (e) {}
  const saveSlip = () => { try { localStorage.setItem("hw_slip", JSON.stringify({ at: Date.now(), legs: sgpByGame })); } catch (e) {} };
  const STAT_LBL = { pts: "points", reb: "rebounds", ast: "assists", fg3m: "3-pointers", pra: "pts+reb+ast", pr: "pts+reb", pa: "pts+ast", ra: "reb+ast",
    stl: "steals", blk: "blocks", stocks: "steals+blocks", tov: "turnovers", min: "minutes", dd: "double-double", td: "triple-double" };
  const sgpKey = (a, h) => `${a || cur.away}@${h || cur.home}`;
  const legsFor = (key) => sgpByGame[key] || (sgpByGame[key] = []);
  function toast(msg) {
    let t = document.querySelector(".toast");
    if (!t) { t = document.createElement("div"); t.className = "toast"; document.body.appendChild(t); }
    t.textContent = msg; t.style.display = "block";
    clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = "none"), 1800);
  }
  function addLeg(key, leg) {
    const L = legsFor(key);
    const same = (a, b) => a.type === b.type && a.id === b.id && a.stat === b.stat && (a.type !== "ml" || a.side === b.side);
    const i = L.findIndex((x) => same(x, leg));
    if (i >= 0) L[i] = leg; else L.push(leg);
    if (key === sgpKey()) renderSgp();
    renderSlip();
    pulseDock();
    toast(`Added to ${key.replace("@", " @ ")}: ${legText(leg, key)}`);
  }
  function legText(l, key) {
    const [ga, gh] = (key || sgpKey()).split("@");
    if (l.type === "prop") {
      const nm_ = players[l.id] ? players[l.id].name : "?";
      if (l.stat === "dd" || l.stat === "td") return `${nm_} ${STAT_LBL[l.stat]}: ${l.side === "u" ? "No" : "Yes"}`;
      return `${nm_} ${l.side === "o" ? "over" : "under"} ${l.line} ${STAT_LBL[l.stat]}`;
    }
    const team = l.side === "home" ? gh : ga;
    if (l.type === "ml") return `${team} to win`;
    if (l.type === "spread") return `${team} ${fmtLine(l.line)}`;
    if (l.type === "ttotal") return `${l.team === "home" ? gh : ga} team total ${l.side === "o" ? "over" : "under"} ${l.line}`;
    if (l.type === "h1total") return `1st half ${l.side === "o" ? "over" : "under"} ${l.line}`;
    return `${l.side === "o" ? "Over" : "Under"} ${l.line} total points`;
  }
  function sgpForm() {
    const t = $("sgpType").value, st = $("sgpStat").value, yn = st === "dd" || st === "td";
    $("sgpPlayer").style.display = $("sgpStat").style.display = t === "prop" ? "" : "none";
    $("sgpTeam").style.display = t === "ml" || t === "spread" ? "" : "none";
    $("sgpLine").style.display = t === "ml" || (t === "prop" && yn) ? "none" : "";
    $("sgpSide").style.display = t === "ml" || t === "spread" ? "none" : "";
    const want = t === "prop" && yn ? `<option value="o">Yes</option><option value="u">No</option>` : `<option value="o">Over</option><option value="u">Under</option>`;
    if ($("sgpSide").innerHTML !== want) $("sgpSide").innerHTML = want;
    if (!projResult) return;
    // sensible default line
    if (t === "prop" && !yn) {
      const id = $("sgpPlayer").value, P = projResult.players[id];
      if (P) $("sgpLine").value = lines[id + "|" + st] != null ? lines[id + "|" + st] : Math.floor(meanOf(P.d[st])) + 0.5;
    } else if (t === "spread") {
      const sp = num($("mSpread").value), home = $("sgpTeam").value === "home";
      if (sp != null) $("sgpLine").value = home ? sp : -sp;
      else { const m = meanOf(Array.from(projResult.home, (h, i) => h - projResult.away[i])); const fair = Math.round(m) + 0.5; $("sgpLine").value = home ? -fair : fair; }
    } else if (t === "total") {
      const tl = num($("mTotal").value);
      $("sgpLine").value = tl != null ? tl : Math.floor(meanOf(Array.from(projResult.home, (h, i) => h + projResult.away[i]))) + 0.5;
    }
  }
  function sgpFillPlayers() {
    const ps = Object.values(projResult.players).map((p) => ({ p, min: meanOf(p.d.min) })).filter((x) => x.min >= 3)
      .sort((a, b) => (a.p.team === cur.away ? 0 : 1) - (b.p.team === cur.away ? 0 : 1) || b.min - a.min);
    const keep = $("sgpPlayer").value;
    $("sgpPlayer").innerHTML = ps.map((x) => `<option value="${x.p.id}">${x.p.team} · ${x.p.name}</option>`).join("");
    if (keep && ps.some((x) => x.p.id === keep)) $("sgpPlayer").value = keep;
    $("sgpTeam").innerHTML = `<option value="away">${cur.away}</option><option value="home">${cur.home}</option>`;
    sgpForm();
  }
  function initSgp() {
    $("sgpType").onchange = $("sgpStat").onchange = $("sgpPlayer").onchange = $("sgpTeam").onchange = sgpForm;
    $("btnSgpAdd").onclick = () => {
      const t = $("sgpType").value, line = num($("sgpLine").value), side = $("sgpSide").value;
      let leg;
      if (t === "prop") { const st = $("sgpStat").value; leg = { type: "prop", id: $("sgpPlayer").value, stat: st, side, line: st === "dd" || st === "td" ? 0.5 : line }; }
      else if (t === "ml") leg = { type: "ml", side: $("sgpTeam").value };
      else if (t === "spread") leg = { type: "spread", side: $("sgpTeam").value, line };
      else leg = { type: "total", side, line };
      if (leg.line == null && t !== "ml") { toast("Enter a line first"); return; }
      addLeg(sgpKey(), leg);
    };
    $("btnSgpClear").onclick = () => { sgpByGame[sgpKey()] = []; renderSgp(); renderSlip(); };
    $("sgpBook").oninput = renderSgp;
    $("slipBook").oninput = renderSlip;
    $("btnSlipClear").onclick = () => { for (const k in sgpByGame) sgpByGame[k] = []; renderSlip(); if (projResult) renderSgp(); };
  }
  function renderSgp() {
    if (!projResult) return;
    const legs = legsFor(sgpKey());
    if (!legs.length) {
      $("sgpLegs").innerHTML = `<tr><td class="dim" style="text-align:left">No legs yet. Pick one above, or use the O / U buttons in the props table.</td></tr>`;
      $("sgpCards").innerHTML = ""; $("sgpEv").textContent = "";
      return;
    }
    const e = SGP.evaluate(legs, projResult);
    const anyPush = e.legs.some((x) => x.push > 0);
    $("sgpLegs").innerHTML = `<tr><th>#</th><th>Leg</th><th>Model</th><th>Fair odds</th>${anyPush ? "<th>Push</th>" : ""}<th></th></tr>` +
      legs.map((l, i) => {
        const out = l.type === "prop" && !projResult.players[l.id];
        return `<tr><td>${i + 1}</td><td>${legText(l)}${out ? ' <span class="st">(marked out)</span>' : ""}</td><td>${pct(e.legs[i].p)}</td><td>${american(e.legs[i].p)}</td>${anyPush ? `<td>${e.legs[i].push ? pct(e.legs[i].push) : ""}</td>` : ""}<td><button class="x" data-i="${i}" title="remove">×</button></td></tr>`;
      }).join("");
    $("sgpLegs").querySelectorAll("button.x").forEach((b) => (b.onclick = () => { legs.splice(+b.dataset.i, 1); renderSgp(); renderSlip(); }));
    const lift = e.lift;
    const liftTxt = lift == null ? "–" : `${lift.toFixed(2)}×`;
    const liftSub = lift == null ? "" : lift >= 1.05 ? "legs help each other" : lift <= 0.95 ? "legs work against each other" : "about independent";
    const cards = [
      ["All legs hit", both(pct(e.joint), oneIn(e.joint)), `±${(e.se * 100).toFixed(1)}% · ${e.hits.toLocaleString()} of ${e.n.toLocaleString()} sims`],
      ["Fair parlay odds", american(e.joint), e.joint > 0 ? `decimal ${(1 / e.joint).toFixed(2)}` : ""],
      ["If legs were independent", pct(e.indep), `fair ${american(e.indep)}`],
      ["Correlation", `<span class="${lift >= 1.05 ? "lift-hi" : lift <= 0.95 ? "lift-lo" : ""}">${liftTxt}</span>`, liftSub],
    ];
    $("sgpCards").innerHTML = cards.map(([k, v, s2]) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s2}</div></div>`).join("");
    const D = SGP.toDecimal($("sgpBook").value);
    let ev = "";
    if (D) {
      const be = 1 / D, edge = e.joint * D - 1;
      ev = both(`Book implies ${pct(be)} · model ${pct(e.joint)} · <b class="${edge > 0 ? "edge-hi" : "edge-lo"}">EV ${edge >= 0 ? "+" : "−"}$${Math.abs(edge * 100).toFixed(0)} per $100</b>`, parlaySentence(e.joint, D));
      if (e.hits < 40) ev += ` <span class="dim">(only ${e.hits} hits in the sims: run more simulations for a steadier number)</span>`;
      else if (Math.abs(e.joint - be) < 2 * e.se) ev += ` <span class="dim">— within simulation noise at ${e.n.toLocaleString()} sims; try 10,000+ before trusting it</span>`;
    } else if ($("sgpBook").value) ev = `<span class="dim">Enter American (+450, -120) or decimal (5.5) odds.</span>`;
    if (anyPush) ev += ` <span class="dim">Pushes count as not hitting; use half-point lines to avoid them.</span>`;
    $("sgpEv").innerHTML = ev;
  }

  // ---------------- alt-line ladders ----------------
  const ladderOdds = {}; // `${scope}|${line}|o|u` -> book odds text
  const ladderLegs = {}; // scope -> [[legO, legU], ...] for the add buttons
  function ladderLines(sorted, mark) { // half-point lines around the median, covering roughly the middle 90%
    const lo = quant(sorted, 0.05), hi = quant(sorted, 0.95), range = Math.max(1, hi - lo);
    const step = range <= 12 ? 1 : range <= 24 ? 2 : range <= 36 ? 3 : range <= 60 ? 5 : 10; // whole steps keep every rung on a half point (no pushes)
    const center = Math.floor(quant(sorted, 0.5)) + 0.5, out = new Set();
    for (let k = -8; k <= 8; k++) {
      const l = center + k * step;
      if (l >= 0.5 && l >= lo - step && l <= hi + step) out.add(l);
    }
    if (mark != null && isFinite(mark)) out.add(mark);
    return [...out].sort((a, b) => a - b);
  }
  /* rows: [{line, label, o, u, oLbl, uLbl, legO, legU, mine}] */
  function ladderTable(tbl, scope, key, rows, oHead, uHead) {
    ladderLegs[scope] = rows.map((r) => [r.legO, r.legU]);
    const evCell = (p, side, r) => {
      const v = ladderOdds[`${scope}|${r.line}|${side}`] || "", D = SGP.toDecimal(v);
      const ev = D ? p * D - 1 : null;
      return `<td><input data-s="${side}" data-l="${r.line}" type="text" value="${v}" placeholder="odds"></td>` +
        `<td>${ev == null ? "" : `<span class="${ev > 0 ? "edge-hi" : "edge-lo"}">${ev >= 0 ? "+" : "−"}$${Math.abs(ev * 100).toFixed(0)}</span>`}</td>`;
    };
    tbl.innerHTML = `<tr><th>Line</th><th>${oHead}</th><th>Fair</th><th>Book</th><th>EV/$100</th><th>${uHead}</th><th>Fair</th><th>Book</th><th>EV/$100</th><th>Parlay</th></tr>` +
      rows.map((r, i) => `<tr class="${r.mine ? "mine" : ""}"><td>${r.label}</td>
        <td class="${r.o >= 0.56 ? "edge-hi" : ""}">${pct(r.o)}</td><td>${american(r.o)}</td>${evCell(r.o, "o", r)}
        <td class="${r.u >= 0.56 ? "edge-lo" : ""}">${pct(r.u)}</td><td>${american(r.u)}</td>${evCell(r.u, "u", r)}
        <td><button class="add" data-i="${i}" data-s="0">${r.oLbl}</button><button class="add" data-i="${i}" data-s="1">${r.uLbl}</button></td></tr>`).join("");
    tbl.querySelectorAll("input").forEach((inp) => (inp.onchange = () => {
      ladderOdds[`${scope}|${inp.dataset.l}|${inp.dataset.s}`] = inp.value.trim();
      ladderTable(tbl, scope, key, rows, oHead, uHead);
    }));
    tbl.querySelectorAll("button.add").forEach((b) => (b.onclick = () => addLeg(key, ladderLegs[scope][+b.dataset.i][+b.dataset.s])));
  }
  function renderGameLadder() {
    if (!projResult) return;
    const r = projResult, A = cur.away, H = cur.home, key = sgpKey();
    const opts = [["spread", `${H} spread`], ["total", "Game total"], ["ttA", `${A} team total`], ["ttH", `${H} team total`], ["h1", "1st half total"]];
    const sel = $("ladMarket").value || "spread";
    $("ladMarket").innerHTML = opts.map(([v, l]) => `<option value="${v}" ${v === sel ? "selected" : ""}>${l}</option>`).join("");
    const sortA = (a) => Array.from(a).sort((x, y) => x - y);
    const sp = num($("mSpread").value), tl = num($("mTotal").value);
    let rows = [], oH = "Over", uH = "Under";
    if (sel === "spread") {
      const m = sortA(Array.from(r.home, (h, i) => h - r.away[i]));
      oH = `${H} covers`; uH = `${A} covers`;
      rows = ladderLines(m, sp != null ? -sp : null).map((ml) => {
        const s = -ml; // home spread
        return { line: s, label: `${H} ${fmtLine(s)} / ${A} ${fmtLine(-s)}`, o: pOver(m, ml), u: pUnder(m, ml), oLbl: H, uLbl: A, mine: sp != null && s === sp,
          legO: { type: "spread", side: "home", line: s }, legU: { type: "spread", side: "away", line: -s } };
      }).sort((a, b) => a.line - b.line);
    } else {
      const src = sel === "total" ? Array.from(r.home, (h, i) => h + r.away[i]) : sel === "ttA" ? r.away : sel === "ttH" ? r.home : Array.from(r.home1h, (h, i) => h + r.away1h[i]);
      const t = sortA(src), mark = sel === "total" ? tl : null;
      rows = ladderLines(t, mark).map((l) => {
        const leg = (side) => sel === "total" ? { type: "total", side, line: l } : sel === "h1" ? { type: "h1total", side, line: l } : { type: "ttotal", team: sel === "ttA" ? "away" : "home", side, line: l };
        return { line: l, label: String(l), o: pOver(t, l), u: pUnder(t, l), oLbl: "O", uLbl: "U", mine: mark != null && l === mark, legO: leg("o"), legU: leg("u") };
      });
    }
    ladderTable($("ladGame"), `${key}|${sel}`, key, rows, oH, uH);
  }

  // ---------------- player card ----------------
  let logs = null, logsP = null, card = null;
  const LOG_IX = { min: 4, pts: 5, reb: 6, ast: 7, fg3m: 8, stl: 9, blk: 10, tov: 11 };
  const CARD_STATS = ["pts", "reb", "ast", "fg3m", "pra", "pr", "pa", "ra", "stl", "blk", "stocks", "tov", "min"];
  const COMBO = { pra: ["pts", "reb", "ast"], pr: ["pts", "reb"], pa: ["pts", "ast"], ra: ["reb", "ast"], stocks: ["stl", "blk"] };
  // how many of points, rebounds, assists, steals, blocks reached 10 in a game-log row
  const tens = (r) => ["pts", "reb", "ast", "stl", "blk"].filter((c) => r[LOG_IX[c]] >= 10).length;
  const nines = (r) => ["pts", "reb", "ast", "stl", "blk"].filter((c) => r[LOG_IX[c]] >= 8 && r[LOG_IX[c]] < 10).length;
  const logVal = (row, k) => (COMBO[k] ? COMBO[k].reduce((a, c) => a + row[LOG_IX[c]], 0) : row[LOG_IX[k]]);
  function loadLogs() {
    if (!logsP) logsP = fetch("data/logs.json").then((r) => r.json()).then((j) => (logs = j)).catch(() => (logs = {}));
    return logsP;
  }
  function simFor(id, key) { // the player's simulated distribution, if this game has been simulated
    if (projResult && projResult.players[id] && (!key || key === sgpKey())) return projResult.players[id];
    if (slate) for (const x of slate.games) if ((!key || `${x.g.away}@${x.g.home}` === key) && x.res.players[id]) return x.res.players[id];
    if (projResult && projResult.players[id]) return projResult.players[id];
    return null;
  }
  function openPlayer(id, stat, key) {
    card = { id, stat: CARD_STATS.includes(stat) ? stat : "pts", key: key || null, vs: null, season: null, view: (card && card.view) || "15" };
    $("pcard").classList.remove("hidden");
    $("pcardBox").innerHTML = `<p class="dim">Loading game logs…</p>`;
    loadLogs().then(renderCard);
  }
  function closeCard() { $("pcard").classList.add("hidden"); card = null; }
  function renderCard() {
    if (!card) return;
    const { id, stat: k } = card, P = players[id];
    let mp = null; for (const t in model.teams) { const f = model.teams[t].players.find((x) => x.id === id); if (f) { mp = f; break; } }
    const rows = (logs && logs.players && logs.players[id]) || [];
    // season filter (default: this season); "all" = every season in the data
    const selY = card.season || String(model.season);
    const inSel = (r) => selY === "all" || r[3] === +selY;
    const played = rows.filter((r) => !r[19] && inSel(r));
    const cur_ = played;
    const yrs = [...new Set(rows.map((r) => r[3]))].sort((a, b) => b - a);
    if (!yrs.includes(model.season)) yrs.unshift(model.season);
    const seasonOpts = yrs.map((y) => `<option value="${y}" ${String(y) === selY ? "selected" : ""}>${y === model.season ? "This season" : seasonLbl(y)}</option>`).join("") +
      `<option value="all" ${selY === "all" ? "selected" : ""}>All seasons</option>`;
    const sim = simFor(id, card.key);
    const team = P.team, [ga, gh] = (card.key || "").split("@");
    const opp = card.key ? (team === ga ? gh : team === gh ? ga : null) : null;
    const key = id + "|" + k;
    const simMean = sim && sim.d[k] ? meanOf(sim.d[k]) : null;
    const recentForLine = played.slice(-10).map((r) => logVal(r, k));
    // same line as the Today page: yours, else the sportsbook's, else his season average; the model's own number only as a last resort
    const lf_ = lineFor(id, k, $("dateSel").value);
    const line = lf_ ? lf_.line : simMean != null ? Math.floor(simMean) + 0.5 : recentForLine.length ? Math.floor(meanOf(recentForLine)) + 0.5 : 0.5;
    const lineSrc = !lf_ ? "" : lf_.src === "book" ? ` (${bookLabel()} line)` : lf_.src === "avg" ? " (his season average)" : " (your line)";
    const avg = (rs) => (rs.length ? meanOf(rs.map((r) => logVal(r, k))) : null);
    const hit = (rs) => { const o = rs.filter((r) => logVal(r, k) > line).length; return rs.length ? `${o}/${rs.length}` : "–"; };
    const hitPct = (rs) => (rs.length ? rs.filter((r) => logVal(r, k) > line).length / rs.length : null);
    const L5 = played.slice(-5), L10 = played.slice(-10);
    const vsOpp = opp ? played.filter((r) => r[1] === opp) : [];
    const f1 = (x) => (x == null ? "–" : x.toFixed(1));
    const cards = [
      ["Model tonight", sim ? f1(simMean) : "–", sim ? `median ${quant(sim.d[k], 0.5)} · over ${line}: ${pct(pOver(sim.d[k], line))}` : "run this game (Projections or Slate)"],
      [selY === "all" ? "All seasons" : +selY === model.season ? "This season" : seasonLbl(+selY), f1(avg(cur_)), `${cur_.length} games · over ${line}: ${hit(cur_)}`],
      ["Last 5", f1(avg(L5)), `over ${line}: ${hit(L5)}`],
      ["Last 10", f1(avg(L10)), `over ${line}: ${hit(L10)}${L10.length < 10 ? ` (only ${L10.length} games)` : ""}`],
    ];
    if (opp) cards.push([`vs ${opp}`, f1(avg(vsOpp)), vsOpp.length ? `${vsOpp.length} game${vsOpp.length > 1 ? "s" : ""} · over ${line}: ${hit(vsOpp)}` : "no games in the data"]);
    // double-doubles and triple-doubles: his record, close calls, and the model's chance tonight
    const ddN = (rs) => rs.filter((r) => tens(r) >= 2).length, tdN = (rs) => rs.filter((r) => tens(r) >= 3).length;
    const close = cur_.filter((r) => tens(r) === 1 && nines(r) >= 1).length, closeTd = cur_.filter((r) => tens(r) === 2 && nines(r) >= 1).length;
    const pDD = sim && sim.d.dd ? meanOf(sim.d.dd) : null, pTD = sim && sim.d.td ? meanOf(sim.d.td) : null;
    const seasonName = selY === "all" ? "all seasons" : +selY === model.season ? "this season" : seasonLbl(+selY);
    const frac = (n, d) => (d ? `${n} of ${d} <span class="dim">(${Math.round((n / d) * 100)}%)</span>` : "–");
    const ddBox = (cur_.length || pDD != null) ? `<div class="ddbox"><h4>Double-doubles &amp; triple-doubles</h4><div class="ddgrid">
        <div><div class="k">Double-doubles</div><div class="v">${frac(ddN(cur_), cur_.length)}</div><div class="s">${seasonName} · last 10: ${ddN(L10)} of ${L10.length}${close ? ` · ${close} near-miss${close > 1 ? "es" : ""} (one stat at 8–9)` : ""}</div></div>
        <div><div class="k">Triple-doubles</div><div class="v">${frac(tdN(cur_), cur_.length)}</div><div class="s">${seasonName} · last 10: ${tdN(L10)}${closeTd ? ` · ${closeTd} near-miss${closeTd > 1 ? "es" : ""}` : ""}</div></div>
        <div><div class="k">Model tonight</div><div class="v">${pDD != null ? `DD ${pct(pDD)}` : "–"}</div><div class="s">${pDD != null ? `fair ${american(Math.min(0.999, Math.max(0.001, pDD)))}${ddBook(id, "dd") != null ? priceVsFair(ddBook(id, "dd"), pDD) : ""} · triple-double ${pTD >= 0.001 ? pct(pTD) + " (fair " + american(Math.min(0.999, pTD)) + ")" : "under 0.1%"}` : "run this game to see tonight's chance"}</div></div>
      </div>${card.key && pDD != null ? `<div class="ddbtns"><button class="add" id="pcDD">Add double-double: Yes</button><button class="add" id="pcDDn">No</button>${pTD >= 0.005 ? ` <button class="add" id="pcTD">Add triple-double: Yes</button>` : ""}</div>` : ""}</div>` : "";
    const statOpts = CARD_STATS.map((x) => `<option value="${x}" ${x === k ? "selected" : ""}>${STAT_LBL[x]}</option>`).join("");
    const st = mp && mp.status ? ` · <span class="st">${mp.status}</span>` : "";
    const slipBtn = card.key ? `<button class="add" id="pcO">Add over to parlay</button><button class="add" id="pcU">Add under</button>` : "";
    // bar chart of the last 15 games played
    // "Show" menu: last 15 / 10 / 5 games, or head to head (every season in the data) against tonight's opponent,
    // or the team picked in the "vs. team" section when there's no game tonight
    const h2hOpp = opp || card.vs || null;
    const view = card.view === "h2h" && !h2hOpp ? "15" : card.view;
    const h2hAll = h2hOpp ? rows.filter((r) => r[1] === h2hOpp).sort((a, b) => (a[0] < b[0] ? -1 : 1)) : [];
    const nView = view === "h2h" ? 15 : +view;
    const bars = view === "h2h" ? h2hAll.filter((r) => !r[19]).slice(-15) : played.slice(-nView);
    const viewOpts = [["15", "Last 15 games"], ["10", "Last 10 games"], ["5", "Last 5 games"], ["h2h", h2hOpp ? `Head to head vs ${h2hOpp}` : "Head to head (no opponent)"]]
      .map(([v, t]) => `<option value="${v}" ${v === view ? "selected" : ""} ${v === "h2h" && !h2hOpp ? "disabled" : ""}>${t}</option>`).join("");
    const viewAvg = bars.length ? meanOf(bars.map((r) => logVal(r, k))) : null, viewOver = bars.filter((r) => logVal(r, k) > line).length;
    const viewTitle = view === "h2h" ? `Head to head vs ${h2hOpp} · all seasons` : `Last ${bars.length} games${selY === "all" ? "" : ` (${+selY === model.season ? "this season" : seasonLbl(+selY)})`}`;
    const W = 600, H = 200, padL = 38, padB = 30, padT = 16, maxV = Math.max(line * 1.25, ...bars.map((r) => logVal(r, k)), 1);
    const bw = (W - padL - 8) / Math.max(bars.length, 1);
    const Y = (v) => H - padB - (v / maxV) * (H - padB - padT);
    let svg = "";
    bars.forEach((r, i) => {
      const v = logVal(r, k), x = padL + i * bw, c = v > line ? "#3ecf8e" : v < line ? "#ef5b5b" : "#7d8ea1";
      svg += `<rect x="${x + 2}" y="${Y(v)}" width="${bw - 4}" height="${H - padB - Y(v)}" fill="${c}" opacity="${r[3] === model.season ? 0.85 : 0.4}"><title>${r[0]} ${r[2] ? "vs" : "@"} ${r[1]}: ${v}</title></rect>`;
      svg += `<text x="${x + bw / 2}" y="${Y(v) - 4}" fill="#e8eef5" font-size="11" font-family="monospace" text-anchor="middle">${v}</text>`;
      svg += `<text x="${x + bw / 2}" y="${H - padB + 13}" fill="#7d8ea1" font-size="10" font-family="monospace" text-anchor="middle">${r[2] ? "" : "@"}${r[1]}</text>`;
      svg += `<text x="${x + bw / 2}" y="${H - padB + 25}" fill="#4d5d6e" font-size="9" font-family="monospace" text-anchor="middle">${r[0].slice(5).replace("-", "/")}</text>`;
    });
    svg += `<line x1="${padL}" x2="${W - 4}" y1="${Y(line)}" y2="${Y(line)}" stroke="#ff8a3d" stroke-dasharray="4 4"/><text x="${padL - 4}" y="${Y(line) + 4}" fill="#ff8a3d" font-size="11" font-family="monospace" text-anchor="end">${line}</text>`;
    // game log table, newest first
    const cols = ["min", "pts", "reb", "ast", "fg3m", "stl", "blk", "tov"];
    const hlCols = COMBO[k] || [k];
    let lastYr = null;
    let shown = view === "h2h" ? h2hAll.slice() : rows.filter(inSel);
    shown.sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (view !== "h2h" && bars.length) { const from = bars[0][0]; shown = shown.filter((r) => r[0] >= from); } // same games as the chart (plus any DNPs in between)
    const logRows = shown.slice().reverse().map((r) => {
      let pre = "";
      if (r[3] !== lastYr) { pre = `<tr class="sep"><td colspan="16">${r[3] - 1}-${String(r[3]).slice(2)} season</td></tr>`; lastYr = r[3]; }
      const ha = r[2] ? "vs" : "@";
      if (r[19]) return pre + `<tr class="dnp"><td>${r[0].slice(5).replace("-", "/")}</td><td>${ha} ${r[1]}</td><td colspan="12" style="text-align:left">DNP — ${r[19]}</td></tr>`;
      const v = logVal(r, k), cls = v > line ? "ov" : v < line ? "un" : "";
      return pre + `<tr class="${r[3] === model.season ? "" : "prev"}"><td>${r[0].slice(5).replace("-", "/")}</td><td>${ha} ${r[1]}</td>` +
        cols.map((c) => `<td class="${hlCols.includes(c) ? "hl " + cls : ""}">${r[LOG_IX[c]]}</td>`).join("") +
        `<td>${r[12]}-${r[13]}</td><td>${r[8]}-${r[14]}</td><td>${r[15]}-${r[16]}</td><td>${r[17] > 0 ? "+" : ""}${r[17]}</td>${COMBO[k] ? `<td class="hl ${cls}">${v}</td>` : ""}<td>${tens(r) >= 3 ? `<span class="ddtag td">TD</span>` : tens(r) === 2 ? `<span class="ddtag">DD</span>` : ""}</td></tr>`;
    }).join("");
    let take = "";
    const ctx = card.key ? gameCtx(card.key) : null;
    if (ctx && sim && sim.d[k]) {
      const o = pOver(sim.d[k], line), u = pUnder(sim.d[k], line), side = o >= u ? "o" : "u", pr = Math.max(o, u), c = conf(pr);
      const rs = reasonsFor(id, k, side, ctx, line);
      take = `<div class="take"><b>Model's take:</b> ${c.label === "Pass" ? `toss-up at ${line} ${STAT_LBL[k]}${lineSrc} (${inTen(pr)} either way)` : `${side === "o" ? "OVER" : "UNDER"} ${line} ${STAT_LBL[k]}<span class="dim">${lineSrc}</span> · <span class="${c.cls}">${c.label}</span> <span class="stars">${c.stars}</span> · hits ${inTen(pr)}`}${lf_ && lf_.src === "book" ? priceVsFair(side === "o" ? lf_.book.o : lf_.book.u, pr) : ` <span class="dim">· fair ${american(pr)}</span>`}<br>${whyHtml(rs)}</div>`;
    }
    $("pcardBox").innerHTML = `<button class="close" id="pcClose">✕</button>
      <h2>${P.name} <span class="pos">${P.pos}</span> <button class="fav ${favs.has(id) ? "on" : ""}" id="pcFav" title="Pin this player on the Today page">${favs.has(id) ? "★ Favorite" : "☆ Favorite"}</button></h2>
      <div class="meta"><span class="teamtag" style="background:${col(team)}"></span>${model.teams[team].name}${opp ? ` · tonight ${team === gh ? "vs" : "@"} ${opp}` : ""}${mp ? ` · proj ${mp.min.toFixed(1)} min · DEF ${(mp.d || 0) > 0 ? "+" : ""}${(mp.d || 0).toFixed(1)}` : ""}${st}</div>
      ${take}
      <div class="ctl"><label>Season <select id="pcSeason">${seasonOpts}</select></label><label>Stat <select id="pcStat">${statOpts}</select></label><label>Line <input id="pcLine" type="number" step="0.5" value="${line}"></label><label>Show <select id="pcView">${viewOpts}</select></label>${slipBtn}
        <span class="dim">Green = over the line, red = under. The line is shared with the props tables.</span></div>
      <div class="cards">${cards.map(([a, b2, c]) => `<div class="card"><div class="k">${a}</div><div class="v">${b2}</div><div class="s">${c}</div></div>`).join("")}</div>
      ${ddBox}
      <div class="charts2"><div><h4>${viewTitle} · ${STAT_LBL[k]}</h4>${bars.length ? `<svg viewBox="0 0 ${W} ${H}">${svg}</svg><div class="viewsum">avg <b>${viewAvg.toFixed(1)}</b> · over ${line} in <b>${viewOver} of ${bars.length}</b></div>` : `<p class="dim">${view === "h2h" ? `No games against ${h2hOpp} in the data.` : "No games yet."}</p>`}</div>
        <div><h4>Model distribution tonight</h4>${sim ? `<svg id="pcHist" viewBox="0 0 600 200"></svg>` : `<p class="dim">Not simulated yet. Open the game on Projections or run the Slate.</p>`}</div></div>
      ${sim ? `<h4 class="lad adv">Alt-line ladder · ${STAT_LBL[k]} <span class="dim" style="text-transform:none;letter-spacing:0">· type a book's price on any rung for its EV; O / U adds that rung to the parlay</span></h4><div class="scrollx adv"><table class="props ladder" id="pcLadder"></table></div>` : ""}
      ${matchupLine(P, opp, k)}
      ${vsTeamHtml(id, k, line, rows, team, opp)}
      ${wowyHtml(id, P, k, line, rows)}
      <div class="scrollx"><table class="log"><tr><th>Date</th><th>Opp</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>3PM</th><th>STL</th><th>BLK</th><th>TO</th><th>FG</th><th>3PT</th><th>FT</th><th>+/-</th>${COMBO[k] ? `<th>${k.toUpperCase()}</th>` : ""}<th title="double-double / triple-double">DD</th></tr>${logRows || `<tr><td colspan="14" class="dim">No games in the data.</td></tr>`}</table></div>`;
    if (sim) {
      const d = sim.d[k], mean = meanOf(d), sd = Math.sqrt(meanOf(Array.from(d, (x) => (x - mean) ** 2)));
      const lo = Math.max(0, Math.floor(mean - 3 * sd)), hi = Math.ceil(mean + 3 * sd) + 1;
      hist($("pcHist"), Array.from(d), lo, hi, Math.max(1, Math.round((hi - lo) / 40)), line, Math.max(1, Math.round((hi - lo) / 8)), `line ${line}`);
    }
    if (sim) {
      const d = sim.d[k], ck = card.key || sgpKey();
      const rows = ladderLines(d, line).map((l) => ({ line: l, label: String(l), o: pOver(d, l), u: pUnder(d, l), oLbl: "O", uLbl: "U", mine: l === line,
        legO: { type: "prop", id, stat: k, side: "o", line: l }, legU: { type: "prop", id, stat: k, side: "u", line: l } }));
      ladderTable($("pcLadder"), `${id}|${k}`, ck, rows, "Over", "Under");
    }
    const ddLeg = (stat, side) => () => addLeg(card.key, { type: "prop", id, stat, side, line: 0.5 });
    if ($("pcDD")) $("pcDD").onclick = ddLeg("dd", "o");
    if ($("pcDDn")) $("pcDDn").onclick = ddLeg("dd", "u");
    if ($("pcTD")) $("pcTD").onclick = ddLeg("td", "o");
    $("pcClose").onclick = closeCard;
    $("pcFav").onclick = () => { toggleFav(id); renderCard(); };
    if ($("pcVs")) $("pcVs").onchange = () => { card.vs = $("pcVs").value; renderCard(); };
    $("pcStat").onchange = () => { card.stat = $("pcStat").value; renderCard(); };
    $("pcSeason").onchange = () => { card.season = $("pcSeason").value; renderCard(); };
    $("pcView").onchange = () => { card.view = $("pcView").value; renderCard(); };
    $("pcLine").onchange = () => {
      if ($("pcLine").value === "") delete lines[key]; else lines[key] = +$("pcLine").value;
      renderCard();
      if (projResult) { renderProps(); renderGamePicks(); }
      if (slate) renderSlateProps();
    };
    if (card.key) {
      $("pcO").onclick = () => addLeg(card.key, { type: "prop", id, stat: k, side: "o", line: +$("pcLine").value });
      $("pcU").onclick = () => addLeg(card.key, { type: "prop", id, stat: k, side: "u", line: +$("pcLine").value });
    }
  }
  document.addEventListener("click", (e) => {
    const el = e.target.closest("button") ? null : e.target.closest(".pl[data-pid]");
    if (el && model) { e.preventDefault(); openPlayer(el.dataset.pid, el.dataset.stat, el.dataset.key); return; }
    if (e.target.id === "pcard") closeCard();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && card) closeCard(); });

  // ---------------- defense vs. position + teammate splits (player card, Matchups tab) ----------------
  const POS_NAME = { G: "guards", F: "forwards", C: "centers" };
  const DVP_LBL = { pts: "PTS", reb: "REB", ast: "AST", fg3m: "3PM", stl: "STL", blk: "BLK", pra: "PRA", min: "MIN" };
  function matchupLine(P, opp, k) {
    if (!opp || !model.dvp) return "";
    const pos = P.pos, st = model.dvp.stats.includes(k) ? k : "pts";
    const part = (win, lbl) => {
      const W = model.dvp.windows[win]; if (!W) return "";
      const t = W.teams[opp][pos], lg = W.league[pos][st];
      if (!t || t[st] == null) return "";
      const r = t.rank[st], cls = r <= 5 ? "edge-hi" : r >= 26 ? "edge-lo" : "";
      return `${lbl}: <b>${t[st].toFixed(1)}</b> ${DVP_LBL[st]} per game to ${POS_NAME[pos]} (league ${lg.toFixed(1)}) · <span class="${cls}">rank ${r} of 30</span>`;
    };
    return `<div class="matchup"><b>Matchup</b> · ${opp} defense vs. ${POS_NAME[pos]} (1 = softest) — ${part("season", "this season")} &nbsp;|&nbsp; ${part("last25", "last 25 games")}</div>`;
  }
  function wowyHtml(id, P, k, line, rows) {
    if (!logs || !logs.teams) return "";
    const team = P.team, mates = model.teams[team].players.filter((x) => x.id !== id);
    const outNow = outFor([team]);
    mates.sort((a, b) => outNow.has(b.id) - outNow.has(a.id) || b.min - a.min);
    const windowOf = {}; // teammate's time with this team, per season: [first, last] date
    const win = (xid, season) => {
      const key = xid + "|" + season;
      if (!(key in windowOf)) {
        const xr = ((logs.players[xid] || [])).filter((r) => r[20] === team && r[3] === season);
        windowOf[key] = xr.length ? [xr[0][0], xr[xr.length - 1][0]] : null;
      }
      return windowOf[key];
    };
    const mine = rows.filter((r) => !r[19] && r[20] === team && r[3] >= model.season - 1); // rosters are kept for two seasons
    const out = [];
    for (const X of mates.slice(0, 12)) {
      const wi = [], wo = [];
      for (const r of mine) {
        const w = win(X.id, r[3]);
        if (!w || r[0] < w[0] || r[0] > w[1]) continue; // he wasn't on the team yet / anymore
        const played = (logs.teams[team] || {})[r[0]] || [];
        (played.includes(X.id) ? wi : wo).push(r);
      }
      if (!wo.length) continue;
      out.push({ X, wi, wo, out: outNow.has(X.id) });
    }
    if (!out.length) return `<h4 class="lad">With / without teammates</h4><p class="dim">No games in the data where one of his current teammates sat while he played.</p>`;
    const a = (rs) => (rs.length ? meanOf(rs.map((r) => logVal(r, k))) : null);
    const am = (rs) => (rs.length ? meanOf(rs.map((r) => r[4])) : null);
    const f1 = (x) => (x == null ? "–" : x.toFixed(1));
    return `<h4 class="lad">With / without teammates · ${STAT_LBL[k]} <span class="dim" style="text-transform:none;letter-spacing:0">· games this player played, split by whether the teammate played (this season + last season, while they were teammates)</span></h4>
      <div class="scrollx"><table class="props"><tr><th>Teammate</th><th>Tonight</th><th>Games without</th><th>Avg without</th><th>Avg with</th><th>Difference</th><th>Min without / with</th><th>Over ${line} without</th></tr>` +
      out.map((o) => {
        const aw = a(o.wo), ah = a(o.wi), diff = aw != null && ah != null ? aw - ah : null;
        const hit = o.wo.filter((r) => logVal(r, k) > line).length;
        const dcls = diff == null ? "" : diff >= 2 ? "edge-hi" : diff <= -2 ? "edge-lo" : "";
        return `<tr><td>${o.X.name}<span class="pos">${o.X.pos}</span></td><td>${o.out ? '<span class="st">out</span>' : ""}</td><td>${o.wo.length}</td><td>${f1(aw)}</td><td>${f1(ah)}</td>
          <td class="${dcls}">${diff == null ? "–" : (diff > 0 ? "+" : "") + diff.toFixed(1)}</td><td>${f1(am(o.wo))} / ${f1(am(o.wi))}</td><td>${hit}/${o.wo.length}</td></tr>`;
      }).join("") + `</table></div><p class="dim" style="font-size:12px">Small samples swing a lot: treat fewer than ~5 games as a hint, not a number.</p>`;
  }
  let dvpSort = { col: "pts", dir: -1 };
  function renderDvp() {
    if (!model.dvp) return;
    const pos = $("dvpPos").value, win = $("dvpWin").value, W = model.dvp.windows[win];
    const date = $("dateSel").value, oppOf = {};
    for (const g of model.schedule) if (g.date === date) { oppOf[g.away] = `@ ${g.home}`; oppOf[g.home] = `vs ${g.away}`; }
    let teams = Object.keys(W.teams);
    if ($("dvpTonight").checked && Object.keys(oppOf).length) teams = teams.filter((t) => oppOf[t]);
    const cols = model.dvp.stats.concat(["min"]);
    const c = dvpSort.col;
    teams.sort((a, b) => dvpSort.dir * ((W.teams[a][pos][c] || 0) - (W.teams[b][pos][c] || 0)));
    const lg = W.league[pos];
    $("dvpTable").innerHTML = `<tr><th data-c="team">Defense</th><th>Games</th><th title="the team this defense plays on the selected date">Plays</th>${cols.map((x) => `<th data-c="${x}" class="${x === c ? "sorted" : ""}">${DVP_LBL[x]}${x === c ? (dvpSort.dir < 0 ? " ▾" : " ▴") : ""}</th>`).join("")}</tr>` +
      teams.map((t) => {
        const T = W.teams[t][pos];
        return `<tr><td><span class="teamtag" style="background:${col(t)}"></span>${t}</td><td>${W.teams[t].n}</td><td class="dim">${oppOf[t] || ""}</td>` +
          cols.map((x) => { const r = T.rank[x]; return `<td class="${x === "min" ? "" : r <= 5 ? "soft" : r >= 26 ? "tough" : ""}">${T[x] == null ? "–" : T[x].toFixed(1)}<span class="rk">${r}</span></td>`; }).join("") + "</tr>";
      }).join("") +
      `<tr><td class="dim">League avg</td><td></td><td></td>${cols.map((x) => `<td class="dim">${lg[x] == null ? "–" : lg[x].toFixed(1)}</td>`).join("")}</tr>`;
    $("dvpTable").querySelectorAll("th[data-c]").forEach((th) => (th.onclick = () => {
      const col_ = th.dataset.c; if (col_ === "team") return;
      dvpSort = { col: col_, dir: dvpSort.col === col_ ? -dvpSort.dir : -1 };
      renderDvp();
    }));
  }

  // ---------------- tracker ----------------
  let tracker = null;
  function renderTracker() {
    const go = (T) => {
      tracker = T;
      if (!T || !T.summary || !T.summary.days) {
        $("trackOut").innerHTML = `<p class="dim">Nothing graded yet${T && T.pending ? ` — projections for ${fmtDay(T.pending.date)} are saved and will be graded tomorrow morning` : ""}.</p>`;
        return;
      }
      const S = T.summary, p1 = (x) => (x == null ? "–" : (x * 100).toFixed(1) + "%"), f2 = (x) => (x == null ? "–" : x.toFixed(2));
      const cards = [
        ["Days graded", S.days, `${S.games} games`],
        ["Winners picked", p1(S.winner_pct), "team the model favored"],
        ["Win-prob Brier", f2(S.brier), "lower is better · coin flip = 0.25"],
        ["Margin error", f2(S.margin_mae), "average miss, points"],
        ["Total error", f2(S.total_mae), `bias ${S.total_bias > 0 ? "+" : ""}${f2(S.total_bias)} (model minus actual)`],
      ];
      const SL = { pts: "Points", reb: "Rebounds", ast: "Assists", fg3m: "3-pointers", pra: "Pts+Reb+Ast" };
      const statRows = Object.entries(T.stats).map(([k, v]) => `<tr><td>${SL[k]}</td><td>${v.n.toLocaleString()}</td><td>${f2(v.mae)}</td><td>${v.bias > 0 ? "+" : ""}${f2(v.bias)}</td></tr>`).join("");
      const bucketRows = Object.entries(T.stats).flatMap(([k, v]) => v.buckets.map((b) => {
        const gap = b.hit - b.said, cls = b.n >= 30 ? (gap >= 0.02 ? "edge-hi" : gap <= -0.04 ? "edge-lo" : "") : "dim";
        return `<tr><td>${SL[k]}</td><td>${b.bucket}</td><td>${b.n}</td><td>${p1(b.said)}</td><td class="${cls}">${p1(b.hit)}</td></tr>`;
      })).join("");
      const calRows = T.calibration.map((c) => `<tr><td>${c.bucket}</td><td>${c.n}</td><td>${p1(c.said)}</td><td>${p1(c.won)}</td></tr>`).join("");
      const dayRows = T.days.map((d) => `<tr><td>${fmtDay(d.date)}${d.backfill ? ' <span class="dim">backfill</span>' : ""}</td><td>${d.games}</td><td>${d.right}/${d.games}</td><td>${f2(d.brier)}</td><td>${f2(d.margin_mae)}</td><td>${f2(d.total_mae)}</td><td>${d.pts_mae == null ? "–" : f2(d.pts_mae)}</td></tr>`).join("");
      $("trackOut").innerHTML = `<div class="cards">${cards.map(([a, b2, c]) => `<div class="card"><div class="k">${a}</div><div class="v">${b2}</div><div class="s">${c}</div></div>`).join("")}</div>
        ${T.pending ? `<p class="dim">Saved and waiting to be graded: ${fmtDay(T.pending.date)} (${T.pending.games} games).</p>` : ""}
        <div class="charts">
          <div><h3>Player projections</h3><table class="props"><tr><th>Stat</th><th>Player-games</th><th>Avg miss</th><th>Bias</th></tr>${statRows}</table>
            <p class="dim" style="font-size:12px">Bias = model minus actual; positive means the model ran high.</p></div>
          <div><h3>Win probability: said vs. happened</h3><table class="props"><tr><th>Model gave the favorite</th><th>Games</th><th>Said</th><th>Won</th></tr>${calRows}</table></div>
        </div>
        <h3 class="sec" style="margin-top:16px">Are the model's leans worth anything? <span class="dim">· the "line" here is the player's season average before the game, rounded to x.5, a stand-in for a book line · when the model leaned one way by this much, how often was it right</span></h3>
        <div class="scrollx"><table class="props"><tr><th>Stat</th><th>Model's lean</th><th>Picks</th><th>Model said</th><th>Hit</th></tr>${bucketRows}</table></div>
        <p class="dim" style="font-size:12px">Green = hit more often than the model said (with 30+ picks), red = noticeably less. At −110 you need 52.4% to break even. Real sportsbook lines are sharper than season averages, so these hit rates are an upper bound on what you'd see against a book.</p>
        ${T.prop_cal && Object.keys(T.prop_cal).length ? `<h3 class="sec" style="margin-top:16px">Prop calibration <span class="dim">· refit every morning from the graded games above and applied to every prop chance on the site (Edges, picks, player cards, parlays)</span></h3>
        <div class="scrollx"><table class="props"><tr><th>Stat</th><th>Factor</th><th>Strong leans (65%+) before</th><th>After</th></tr>${Object.entries(T.prop_cal).map(([k, c]) => `<tr><td>${SL[k]}</td><td>${c.B.toFixed(2)}${c.B >= 0.97 ? ' <span class="dim">(no change needed)</span>' : ""}</td><td>${c.before ? `said ${p1(c.before.said)} · hit ${p1(c.before.hit)} <span class="dim">(${c.before.n})</span>` : "–"}</td><td>${c.after ? `said ${p1(c.after.said)} · hit ${p1(c.after.hit)} <span class="dim">(${c.after.n})</span>` : "–"}</td></tr>`).join("")}</table></div>
        <p class="dim" style="font-size:12px">A factor under 1 means the raw simulations leaned too hard and the site pulls those chances toward 50%. The "Are the model's leans worth anything?" table above grades the raw simulations, before this correction.</p>` : ""}
        <h3 class="sec" style="margin-top:16px">By day</h3>
        <div class="scrollx"><table class="props"><tr><th>Date</th><th>Games</th><th>Winners</th><th>Brier</th><th>Margin miss</th><th>Total miss</th><th>Points miss</th></tr>${dayRows}</table></div>`;
    };
    if (tracker) return go(tracker);
    fetch("data/tracker.json").then((r) => (r.ok ? r.json() : null)).then(go).catch(() => go(null));
  }

  // ---------------- head to head ----------------
  function meetings(A, H) { // past games between these two teams, newest first
    if (!logs || !logs.games) return [];
    return logs.games.filter((g) => (g[2] === A && g[3] === H) || (g[2] === H && g[3] === A)).slice().reverse();
  }
  const seasonLbl = (y) => `${y - 1}-${String(y).slice(2)}`;
  function seriesLine(A, H, ms) {
    const w = { [A]: 0, [H]: 0 };
    for (const g of ms) w[g[5] > g[4] ? g[3] : g[2]]++;
    return w;
  }
  function renderH2H() {
    if (!$("h2hBox")) return;
    if (!logs) { loadLogs().then(renderH2H); $("h2hBox").innerHTML = ""; return; }
    const A = cur.away, H = cur.home, ms = meetings(A, H);
    const TA = model.teams[A], TH = model.teams[H];
    if (!ms.length) { $("h2hBox").innerHTML = `<h3 class="sec">Head to head</h3><p class="dim">No meetings between ${TA.short} and ${TH.short} in the last three seasons.</p>`; return; }
    const thisSeason = ms.filter((g) => g[1] === model.season);
    const W = seriesLine(A, H, ms), Ws = seriesLine(A, H, thisSeason);
    const ptsFor = (t, g) => (g[3] === t ? g[5] : g[4]);
    const avgA = meanOf(ms.map((g) => ptsFor(A, g))), avgH = meanOf(ms.map((g) => ptsFor(H, g)));
    const tots = ms.map((g) => g[4] + g[5]);
    const withTot = ms.filter((g) => g[7] != null), overs = withTot.filter((g) => g[4] + g[5] > g[7]).length;
    const withSp = ms.filter((g) => g[6] != null);
    const covers = { [A]: 0, [H]: 0 }; let pushes = 0;
    for (const g of withSp) { const m = g[5] - g[4] + g[6]; if (m === 0) pushes++; else covers[m > 0 ? g[3] : g[2]]++; }
    const lead = W[A] === W[H] ? `The series is tied ${W[A]}–${W[H]}` : `${W[A] > W[H] ? TA.short : TH.short} lead the series ${Math.max(W[A], W[H])}–${Math.min(W[A], W[H])}`;
    const sum = `${lead} over the last three seasons${thisSeason.length ? ` (${Ws[A]}–${Ws[H]} ${A}–${H} this season)` : ""}. On average: ${A} ${avgA.toFixed(1)}, ${H} ${avgH.toFixed(1)}, total ${meanOf(tots).toFixed(1)}.` +
      (withTot.length ? ` They went over the closing total in ${overs} of ${withTot.length}.` : "");
    const advSum = withSp.length ? ` Against the spread: ${A} ${covers[A]}–${covers[H]}${pushes ? `–${pushes}` : ""}.` : "";
    const rows = ms.map((g) => {
      const [d, y, a, h, as, hs, hp, tot, at, ht] = g, win = hs > as ? h : a, mg = Math.abs(hs - as);
      const ats = hp == null ? "" : (() => { const m = hs - as + hp; return m === 0 ? "push" : `${m > 0 ? h : a} covered (${h} ${fmtLine(hp)})`; })();
      const ou = tot == null ? "" : `${as + hs > tot ? "Over" : as + hs < tot ? "Under" : "Push"} ${tot}`;
      return `<tr><td>${fmtDate(d)}</td><td class="dim">${seasonLbl(y)}</td><td>${a} @ ${h}</td>
        <td>${win === a ? `<b>${a} ${as}</b>, ${h} ${hs}` : `${a} ${as}, <b>${h} ${hs}</b>`}</td><td>${win} by ${mg}</td><td>${as + hs}</td>
        <td class="dim">${at}${at && ht ? " · " : ""}${ht}</td><td class="adv">${ats}</td><td class="adv">${ou}</td></tr>`;
    }).join("");
    $("h2hBox").innerHTML = `<h3 class="sec">Head to head <span class="dim">· every meeting in the last three seasons, newest first · rosters change, so older games say less about tonight</span></h3>
      <p class="sum">${sum}<span class="adv">${advSum}</span></p>
      <div class="scrollx"><table class="props"><tr><th>Date</th><th>Season</th><th>Game</th><th>Score</th><th>Margin</th><th>Total</th><th>Top scorers</th><th class="adv">Spread</th><th class="adv">Over / under</th></tr>${rows}</table></div>`;
  }
  function lastMeetingLine(A, H) {
    const ms = meetings(A, H);
    if (!ms.length) return "";
    const g = ms[0], W = seriesLine(A, H, ms);
    const win = g[5] > g[4] ? [g[3], g[5], g[2], g[4]] : [g[2], g[4], g[3], g[5]];
    return `<div class="last">Last meeting ${fmtDate(g[0])}${g[1] !== model.season ? ` (${seasonLbl(g[1])})` : ""}: <b>${win[0]} ${win[1]}</b>–${win[2]} ${win[3]} · last 3 seasons: ${A} ${W[A]}–${W[H]} ${H}</div>`;
  }
  function vsTeamHtml(id, k, line, rows, team, opp) {
    const teams = Object.keys(model.teams).filter((t) => t !== team).sort();
    const sel = card.vs || opp || teams[0];
    const g = rows.filter((r) => !r[19] && r[1] === sel);
    const seasons = new Set(g.map((r) => r[3]));
    const norm = rows.filter((r) => !r[19] && seasons.has(r[3]) && r[1] !== sel);
    const avg = (rs) => (rs.length ? meanOf(rs.map((r) => logVal(r, k))) : null);
    const av = avg(g), an = avg(norm), diff = av != null && an != null ? av - an : null;
    const over = g.filter((r) => logVal(r, k) > line).length;
    const opts = teams.map((t) => `<option ${t === sel ? "selected" : ""}>${t}</option>`).join("");
    let body;
    if (!g.length) body = `<p class="dim">No games against ${sel} in the last three seasons.</p>`;
    else {
      const sum = `${g.length} game${g.length > 1 ? "s" : ""} vs ${sel}: <b>${av.toFixed(1)} ${STAT_LBL[k]}</b>` +
        (diff != null ? ` — ${Math.abs(diff) < 0.5 ? "about his usual" : `<span class="${diff > 0 ? "edge-hi" : "edge-lo"}">${diff > 0 ? "+" : ""}${diff.toFixed(1)} vs. his average</span>`} in those seasons (${an.toFixed(1)})` : "") +
        ` · over ${line} in <b>${over} of ${g.length}</b> · ${meanOf(g.map((r) => r[4])).toFixed(0)} min a game.` +
        (g.length < 4 ? ` <span class="dim">Small sample — a hint, not a number.</span>` : "");
      const tr = g.slice().reverse().map((r) => {
        const v = logVal(r, k), cls = v > line ? "ov" : v < line ? "un" : "";
        return `<tr><td>${fmtDate(r[0])}</td><td class="dim">${seasonLbl(r[3])}${r[20] !== team ? ` · ${r[20]}` : ""}</td><td>${r[2] ? "vs" : "@"} ${r[1]}</td><td>${r[4]}</td>
          <td class="${k === "pts" ? "hl " + cls : ""}">${r[5]}</td><td class="${k === "reb" ? "hl " + cls : ""}">${r[6]}</td><td class="${k === "ast" ? "hl " + cls : ""}">${r[7]}</td><td class="${k === "fg3m" ? "hl " + cls : ""}">${r[8]}</td>
          <td>${r[12]}-${r[13]}</td><td>${r[17] > 0 ? "+" : ""}${r[17]}</td>${COMBO[k] ? `<td class="hl ${cls}">${v}</td>` : ""}</tr>`;
      }).join("");
      body = `<p class="sum">${sum}</p><div class="scrollx"><table class="log"><tr><th>Date</th><th>Season</th><th>Opp</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>3PM</th><th>FG</th><th>+/-</th>${COMBO[k] ? `<th>${k.toUpperCase()}</th>` : ""}</tr>${tr}</table></div>`;
    }
    return `<div class="vsteam"><h4 class="lad">Vs. <select id="pcVs">${opts}</select> ${sel === opp ? '<span class="dim" style="text-transform:none;letter-spacing:0">· tonight\'s opponent</span>' : ""} <span class="dim" style="text-transform:none;letter-spacing:0">· last three seasons (games for other teams marked)</span></h4>${body}</div>`;
  }

  // ---------------- multi-game parlay slip ----------------
  function resultFor(key) {
    if (slate) { const x = slate.games.find((y) => `${y.g.away}@${y.g.home}` === key); if (x) return x.res; }
    if (projResult && key === sgpKey()) return projResult;
    return null;
  }
  function renderSlip() {
    saveSlip();
    if (!$("slipBody")) return;
    const keys = Object.keys(sgpByGame).filter((k) => sgpByGame[k].length);
    const nAll = keys.reduce((a, k) => a + sgpByGame[k].length, 0);
    $("slipDock").classList.toggle("has", nAll > 0);
    $("dockSum").textContent = nAll ? `${nAll} leg${nAll > 1 ? "s" : ""}` : "empty";
    if (!keys.length) {
      $("slipBody").innerHTML = `<p class="dim">Empty. Use the ML / spread / O / U buttons on the games above, the O / U buttons in the props table, or the same-game builder on the Projections tab.</p>`;
      $("slipCards").innerHTML = ""; $("slipEv").textContent = "";
      return;
    }
    let P = 1, Pind = 1, rel2 = 0, missing = 0, nLegs = 0, minHits = Infinity, nMin = Infinity;
    const html = keys.map((key) => {
      const legs = sgpByGame[key], r = resultFor(key);
      nLegs += legs.length;
      const [ga, gh] = key.split("@");
      if (!r) {
        missing++;
        return `<div class="slipgame"><div class="gh"><span>${ga} @ ${gh}</span><span class="st">not simulated — run the slate for its date or open it on Projections</span></div>` +
          legs.map((l, i) => `<div class="leg"><span>${legText(l, key)}</span><span></span><span></span><button class="x" data-k="${key}" data-i="${i}">×</button></div>`).join("") + "</div>";
      }
      const e = SGP.evaluate(legs, r);
      P *= e.joint; Pind *= e.indep;
      if (e.joint > 0) rel2 += (e.se / e.joint) ** 2;
      minHits = Math.min(minHits, e.hits); nMin = Math.min(nMin, e.n);
      const lift = legs.length > 1 && e.lift != null ? ` · correlation <span class="${e.lift >= 1.05 ? "lift-hi" : e.lift <= 0.95 ? "lift-lo" : ""}">${e.lift.toFixed(2)}×</span>` : "";
      return `<div class="slipgame"><div class="gh"><span>${ga} @ ${gh}</span><span class="dim">this game ${pct(e.joint)} (fair ${american(e.joint)})${lift}</span></div>` +
        legs.map((l, i) => `<div class="leg"><span>${legText(l, key)}</span><span>${pct(e.legs[i].p)}</span><span>${american(e.legs[i].p)}</span><button class="x" data-k="${key}" data-i="${i}" title="remove">×</button></div>`).join("") + "</div>";
    }).join("");
    $("slipBody").innerHTML = html;
    $("slipBody").querySelectorAll("button.x").forEach((b) => (b.onclick = () => {
      sgpByGame[b.dataset.k].splice(+b.dataset.i, 1);
      renderSlip();
      if (projResult && b.dataset.k === sgpKey()) renderSgp();
    }));
    if (missing) { $("dockSum").textContent = `${nLegs} legs · not priced yet`;
      $("slipCards").innerHTML = ""; $("slipEv").innerHTML = `<span class="dim">Price shows once every game on the slip has been simulated.</span>`; return; }
    const se = P * Math.sqrt(rel2), lift = Pind > 0 ? P / Pind : null;
    $("dockSum").innerHTML = `${nLegs} leg${nLegs > 1 ? "s" : ""} · <b>${pct(P)}</b> · ${american(P)}`;
    const cards = [
      ["All legs hit", both(pct(P), oneIn(P)), `±${(se * 100).toFixed(1)}% · ${nLegs} legs, ${keys.length} game${keys.length > 1 ? "s" : ""}`],
      ["Fair parlay odds", american(P), P > 0 ? `decimal ${(1 / P).toFixed(2)}` : ""],
      ["If every leg were independent", pct(Pind), `fair ${american(Pind)}`],
      ["Correlation", lift == null ? "–" : `<span class="${lift >= 1.05 ? "lift-hi" : lift <= 0.95 ? "lift-lo" : ""}">${lift.toFixed(2)}×</span>`, "from legs that share a game"],
    ];
    $("slipCards").innerHTML = cards.map(([k, v, s2]) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s2}</div></div>`).join("");
    const D = SGP.toDecimal($("slipBook").value);
    let ev = "";
    if (D) {
      const be = 1 / D, edge = P * D - 1;
      ev = both(`Book implies ${pct(be)} · model ${pct(P)} · <b class="${edge > 0 ? "edge-hi" : "edge-lo"}">EV ${edge >= 0 ? "+" : "−"}$${Math.abs(edge * 100).toFixed(0)} per $100</b>`, parlaySentence(P, D));
      if (minHits < 40) ev += ` <span class="dim">(a game on the slip hit only ${minHits} times in the sims: run more simulations)</span>`;
      else if (Math.abs(P - be) < 2 * se) ev += ` <span class="dim">— within simulation noise at ${nMin.toLocaleString()} sims per game; raise sims before trusting it</span>`;
    } else if ($("slipBook").value) ev = `<span class="dim">Enter American (+1200, -120) or decimal (13.0) odds.</span>`;
    $("slipEv").innerHTML = ev;
  }

  // ---------------- plain language (Simple mode) ----------------
  const both = (adv, simp) => `<span class="adv">${adv}</span><span class="simp">${simp}</span>`;
  const inTen = (p) => { const n = Math.round(p * 10); return n <= 0 ? "less than 1 in 10" : n >= 10 ? "almost always" : `about ${n} in 10`; };
  const oneIn = (p) => (p >= 0.3 ? inTen(p) : p > 0 ? `about 1 in ${1 / p < 10 ? (1 / p).toFixed(1).replace(/\.0$/, "") : Math.round(1 / p)}` : "–"); // likely things read better as "7 in 10"
  const plainPay = (p) => (p > 0 && p < 1 ? `fair price: $100 wins $${Math.round((1 / p - 1) * 100)}` : "");
  function conf(p) { // p = model probability on the better side; tuned to be calibrated on the backtest
    if (p >= 0.62) return { label: "Strong", cls: "lbl-strong", stars: "★★★" };
    if (p >= 0.57) return { label: "Lean", cls: "lbl-lean", stars: "★★" };
    if (p >= 0.53) return { label: "Slight", cls: "lbl-slight", stars: "★" };
    return { label: "Pass", cls: "lbl-pass", stars: "" };
  }
  function pickLabel(o, u) {
    const side = o >= u ? "Over" : "Under", p = Math.max(o, u), c = conf(p);
    if (c.label === "Pass") return `<span class="lbl-pass">Toss-up</span>`;
    return `${side} · <span class="${c.cls}">${c.label}</span> <span class="stars">${c.stars}</span> <span class="dim">(${inTen(p)})</span>`;
  }
  function parlaySentence(p, D) {
    const be = 1 / D, ratio = p / be;
    const verdict = ratio >= 1.08 ? `<b class="edge-hi">a good price</b>` : ratio >= 1.0 ? "about a fair price" : ratio >= 0.92 ? "a slightly bad price" : `<b class="edge-lo">a bad price</b>`;
    return `The model says this hits ${oneIn(p)}. The book pays like it hits ${oneIn(be)} — ${verdict}.`;
  }
  let basis = null; // "season" (this season's stats only) or "blend" (with last season); default from the model
  try { basis = localStorage.getItem("hw_basis"); } catch (e) {}
  let simple = true;
  try { const m = localStorage.getItem("hw_mode"); if (m) simple = m === "simple"; } catch (e) {}
  function applyMode() {
    document.body.classList.toggle("simple", simple);
    $("modeSimple").classList.toggle("on", simple); $("modeAdv").classList.toggle("on", !simple);
    try { localStorage.setItem("hw_mode", simple ? "simple" : "advanced"); } catch (e) {}
  }

  // ---------------- favorites + search ----------------
  let favs = new Set();
  try { favs = new Set(JSON.parse(localStorage.getItem("hw_favs") || "[]")); } catch (e) {}
  function toggleFav(id) {
    if (favs.has(id)) favs.delete(id); else favs.add(id);
    try { localStorage.setItem("hw_favs", JSON.stringify([...favs])); } catch (e) {}
    if (slate) renderToday();
  }
  function gameKeyFor(team, date) {
    const g = model.schedule.find((x) => x.date === date && (x.away === team || x.home === team));
    return g ? `${g.away}@${g.home}` : null;
  }
  function initSearch() {
    const opts = [];
    for (const t in model.teams) for (const p of model.teams[t].players) opts.push(`<option value="${p.name} (${t})">`);
    $("playerList").innerHTML = opts.join("");
    const go = () => {
      const v = $("search").value.trim();
      const m = v.match(/^(.*) \(([A-Z]{2,4})\)$/);
      let id = null;
      if (m) { const f = model.teams[m[2]] && model.teams[m[2]].players.find((p) => p.name === m[1]); if (f) id = f.id; }
      if (!id && v.length >= 3) { const f = findPlayer(v); if (f) id = f.id; }
      if (!id) return;
      $("search").value = "";
      openPlayer(id, "pts", gameKeyFor(players[id].team, $("dateSel").value));
    };
    $("search").onchange = go;
    $("search").onkeydown = (e) => { if (e.key === "Enter") go(); };
  }

  // ---------------- "why?" reasons ----------------
  function seasonRows(id, before) {
    return ((logs && logs.players && logs.players[id]) || []).filter((r) => r[3] === model.season && !r[19] && (!before || r[0] < before));
  }
  function standinLine(id, k, date) {
    const rs = seasonRows(id, date);
    if (rs.length < 3) return null;
    return Math.floor(meanOf(rs.map((r) => logVal(r, k)))) + 0.5;
  }
  function wowyFor(id, team, k, mates) { // [{X, wo: games without, diff: avg without - avg with}]
    if (!logs || !logs.teams) return [];
    const rows = ((logs.players && logs.players[id]) || []).filter((r) => !r[19] && r[20] === team && r[3] >= model.season - 1);
    const out = [];
    for (const X of mates) {
      const xr = (logs.players[X.id] || []);
      const win = {};
      for (const r of xr) if (r[20] === team) { const w = win[r[3]] || (win[r[3]] = [r[0], r[0]]); if (r[0] < w[0]) w[0] = r[0]; if (r[0] > w[1]) w[1] = r[0]; }
      const wi = [], wo = [];
      for (const r of rows) {
        const w = win[r[3]];
        if (!w || r[0] < w[0] || r[0] > w[1]) continue;
        (((logs.teams[team] || {})[r[0]] || []).includes(X.id) ? wi : wo).push(logVal(r, k));
      }
      if (wo.length && wi.length) out.push({ X, wo: wo.length, diff: meanOf(wo) - meanOf(wi) });
    }
    return out;
  }
  function gameCtx(key) { // {g, res, rest} for a matchup that has been simulated
    if (slate) { const x = slate.games.find((y) => `${y.g.away}@${y.g.home}` === key); if (x) return { g: x.g, res: x.res, rest: x.opts.rest }; }
    if (projResult && key === sgpKey()) return { g: schedFor(cur.away, cur.home) || { away: cur.away, home: cur.home, date: $("dateSel").value }, res: projResult, rest: { away: $("restAway").value, home: $("restHome").value } };
    return null;
  }
  function reasonsFor(id, k, side, ctx, line) {
    const pro = [], con = [];
    const add = (supportsOver, txt) => ((supportsOver === (side === "o")) ? pro : con).push(txt);
    const P = players[id], team = P.team, isHome = ctx.g.home === team, opp = isHome ? ctx.g.away : ctx.g.home;
    const sim = ctx.res.players[id];
    const SN = { pts: "points", reb: "rebounds", ast: "assists", fg3m: "threes", pra: "pts+reb+ast" }[k] || STAT_LBL[k];
    // teammates out tonight
    const outNow = outFor([team]);
    const mates = model.teams[team].players.filter((x) => x.id !== id && outNow.has(x.id) && x.min >= 18);
    const ww = wowyFor(id, team, k, mates);
    let generic = 0;
    for (const X of mates) {
      const w = ww.find((z) => z.X.id === X.id);
      const thr = k === "pts" || k === "pra" ? 1.5 : 0.7;
      const last = X.short || lastName(X.name);
      if (w && w.wo >= 3 && Math.abs(w.diff) >= thr) add(w.diff > 0, `${last} is out — he averages ${w.diff > 0 ? "+" : ""}${w.diff.toFixed(1)} ${SN} without him (${w.wo} games)`);
      else if (!generic && X.min >= 25) { generic++; add(true, `${last} is out, so there are more shots and minutes to go around`); }
    }
    // matchup
    if (model.dvp && model.dvp.stats.includes(k)) {
      const T = model.dvp.windows.season.teams[opp][P.pos], r = T && T.rank[k];
      const pos = POS_NAME[P.pos];
      if (r && r <= 6) add(true, `${opp} gives up ${rankPhrase(r, "most")} ${SN} to ${pos}`);
      if (r && r >= 25) add(false, `${opp} allows ${rankPhrase(31 - r, "fewest")} ${SN} to ${pos}`);
    }
    // minutes
    const rs = seasonRows(id);
    if (sim && rs.length >= 3) {
      const pm = meanOf(Array.from(sim.raw ? sim.raw.min : sim.d.min)), sm = meanOf(rs.map((r) => r[4]));
      if (pm - sm >= 3) add(true, `projected for more minutes than usual (${pm.toFixed(0)} vs. ${sm.toFixed(0)})`);
      if (sm - pm >= 3) add(false, `projected for fewer minutes than usual (${pm.toFixed(0)} vs. ${sm.toFixed(0)})`);
    }
    // this season vs. last season: early on, the model expects players to drift back toward their usual level
    const allRows = ((logs && logs.players && logs.players[id]) || []).filter((r) => !r[19]);
    const prevRows = allRows.filter((r) => r[3] === model.season - 1);
    if (basis === "blend" && rs.length >= 3 && prevRows.length >= 15) {
      const ca = meanOf(rs.map((r) => logVal(r, k))), pa = meanOf(prevRows.map((r) => logVal(r, k)));
      const thr = { pts: 3, reb: 1.5, ast: 1.5, fg3m: 0.6, pra: 4 }[k] || 2;
      if (Math.abs(pa - ca) >= thr && (pa > ca) === (side === "o"))
        pro.unshift(`he averaged ${pa.toFixed(1)} last season vs. ${ca.toFixed(1)} so far (${rs.length} games) — early in the season the model expects him to drift back toward his usual level`);
    }
    // last 10 games vs. this line (shown first under "watch out" when it disagrees)
    const L10 = allRows.slice(-10);
    if (L10.length >= 8) {
      const ov = L10.filter((r) => logVal(r, k) > line).length;
      if (side === "u" && ov >= 7) con.unshift(`he's gone over ${line} in ${ov} of his last ${L10.length}`);
      if (side === "o" && L10.length - ov >= 7) con.unshift(`he's stayed under ${line} in ${L10.length - ov} of his last ${L10.length}`);
    }
    // recent form vs the line
    const L5 = rs.slice(-5);
    if (L5.length === 5) {
      const ov = L5.filter((r) => logVal(r, k) > line).length;
      if (ov >= 4) add(true, `went over ${line} in ${ov} of his last 5`);
      if (ov <= 1) add(false, `stayed under ${line} in ${5 - ov} of his last 5`);
    }
    // game environment
    const tot = meanOf(Array.from(ctx.res.home, (h, i) => h + ctx.res.away[i])), lgT = 2 * model.league.pts_per_team;
    if (["pts", "pra", "ast", "fg3m"].includes(k)) {
      if (tot - lgT >= 5) add(true, `high-scoring game expected (total ~${Math.round(tot)})`);
      if (lgT - tot >= 5) add(false, `low-scoring game expected (total ~${Math.round(tot)})`);
    }
    const mySide = isHome ? "home" : "away", oSide = isHome ? "away" : "home";
    if (ctx.rest && ctx.rest[mySide] === "b2b") add(false, `${team} is on the 2nd night of a back-to-back`);
    if (ctx.rest && ctx.rest[oSide] === "b2b") add(true, `${opp} is on the 2nd night of a back-to-back`);
    const n = ctx.res.n; let blow = 0;
    for (let i = 0; i < n; i++) if (Math.abs(ctx.res.home[i] - ctx.res.away[i]) >= 15) blow++;
    if (blow / n >= 0.45 && sim && meanOf(Array.from(sim.d.min)) >= 28) add(false, "a lopsided game could cost him late minutes");
    return { pro, con };
  }
  function lastName(n) {
    const parts = n.split(" ");
    return /^(Jr\.?|Sr\.?|II|III|IV)$/.test(parts[parts.length - 1]) && parts.length > 2 ? parts.slice(-2).join(" ") : parts[parts.length - 1];
  }
  const ordinalN = (n) => (n === 2 ? "2nd" : n === 3 ? "3rd" : n + "th");
  const rankPhrase = (n, word) => (n === 1 ? `the ${word}` : `the ${ordinalN(n)}-${word}`);
  function whyHtml(rs) {
    const pro = rs.pro.slice(0, 3), con = rs.con.slice(0, 1);
    if (!pro.length && !con.length) return `<span class="dim">No single big factor — it's his usual role against this opponent.</span>`;
    return (pro.length ? `Why: ${pro.join("; ")}.` : "") + (con.length ? ` <span class="dim">Watch out: ${con[0]}.</span>` : "");
  }

  // ---------------- model picks for one game ----------------
  /* The model's 3 best plays in a game: each player's best stat against the sportsbook line (or his season average),
     ranked by value at the book's price when there is one (else vs. a standard -110), at most 2 per team. */
  function gamePicks(g, res, opts, date, n) {
    const all = [];
    for (const p of Object.values(res.players)) {
      if (meanOf(p.d.min) < 20) continue;
      let best = null;
      for (const k of PLAY_STATS) {
        const lf = lineFor(p.id, k, date); if (!lf) continue;
        const line = lf.line, user = lf.src !== "avg";
        if (line < 1.5 || (!user && meanOf(p.d[k]) < PLAY_MIN[k])) continue;
        const o = pOver(p.d[k], line), u = pUnder(p.d[k], line);
        const am = (side) => (lf.book ? (side === "o" ? lf.book.o : lf.book.u) : null) ?? -110;
        const ev = (pr, side) => pr * (decOf(am(side)) - 1) - (1 - pr);
        const side = ev(o, "o") >= ev(u, "u") ? "o" : "u", pr = side === "o" ? o : u;
        const cand = { x: { g, res, opts }, p, k, line, user, src: lf.src, book: lf.book, side, pr, o, u, ev: ev(pr, side), price: lf.book ? am(side) : null };
        if (!best || cand.ev > best.ev) best = cand;
      }
      if (best && best.pr >= 0.55) all.push(best);
    }
    all.sort((a, b) => b.ev - a.ev);
    // at most 2 per team, and different stats first (one stat type shouldn't fill the whole list)
    const N = n || 3, perTeam = {}, stats = new Set(), pick = [];
    for (const pass of [true, false]) for (const pl of all) {
      if (pick.length >= N) break;
      if (pick.includes(pl) || (perTeam[pl.p.team] || 0) >= 2 || (pass && stats.has(pl.k))) continue;
      pick.push(pl); perTeam[pl.p.team] = (perTeam[pl.p.team] || 0) + 1; stats.add(pl.k);
    }
    return pick.sort((a, b) => b.ev - a.ev);
  }
  const gradeOf = (p) => (p >= 0.72 ? "A+" : p >= 0.66 ? "A" : p >= 0.62 ? "A-" : p >= 0.59 ? "B+" : p >= 0.56 ? "B" : "C");
  function pickCardBig(pl) {
    const g = pl.x.g, P = pl.p, home = P.team === g.home, opp = home ? g.away : g.home, key = `${g.away}@${g.home}`;
    const S = STAT_LBL[pl.k], over = pl.side === "o", proj = meanOf(pl.p.d[pl.k]);
    const L10 = (((logs && logs.players && logs.players[P.id]) || []).filter((r) => !r[19])).slice(-10);
    const vals = L10.map((r) => logVal(r, pl.k)), hitN = vals.filter((v) => (over ? v > pl.line : v < pl.line)).length, avg10 = vals.length ? meanOf(vals) : null;
    const rs = reasonsFor(P.id, pl.k, pl.side, { g, res: pl.x.res, rest: pl.x.opts && pl.x.opts.rest }, pl.line);
    const summary = vals.length >= 6 && hitN >= Math.ceil(vals.length * 0.6)
      ? `He's been ${over ? "over" : "under"} this number in ${hitN} of his last ${vals.length} and averaged ${avg10.toFixed(1)} across them.`
      : `The model projects ${proj.toFixed(1)}, ${Math.abs(proj - pl.line).toFixed(1)} ${proj > pl.line ? "above" : "below"} the line${rs.pro[0] ? ` — ${rs.pro[0]}` : ""}.`;
    // last-10 bar chart with the line
    const W = 300, H = 110, maxV = Math.max(pl.line * 1.6, ...vals, 1), bw = W / Math.max(10, vals.length);
    const y = (v) => H - 14 - (v / maxV) * (H - 26), ly = y(pl.line);
    const bars = vals.map((v, i) => { const hit = over ? v > pl.line : v < pl.line, x0 = i * bw + 3;
      return `<rect x="${x0}" y="${y(v)}" width="${bw - 6}" height="${Math.max(1, H - 14 - y(v))}" rx="2" fill="${hit ? "var(--good)" : "#46505c"}"/><text x="${x0 + (bw - 6) / 2}" y="${H - 3}" text-anchor="middle" class="mpv">${v}</text>`; }).join("");
    const chart = vals.length ? `<svg viewBox="0 0 ${W} ${H}" class="mpchart">${bars}<line x1="0" x2="${W}" y1="${ly}" y2="${ly}" stroke="#e8c547" stroke-dasharray="4 3"/></svg><div class="dim mpcap">- - - tonight's line, ${pl.line}. Newest on the right.</div>` : `<p class="dim">No games yet this season.</p>`;
    // matchup
    let match = "";
    if (model.dvp && model.dvp.stats.includes(pl.k === "pra" ? "pts" : pl.k)) {
      const st = pl.k === "pra" ? "pts" : pl.k, T = model.dvp.windows.season.teams[opp] && model.dvp.windows.season.teams[opp][P.pos], lg = model.dvp.windows.season.league[P.pos];
      if (T && T.rank[st]) {
        const r = T.rank[st], fewest = 31 - r, posName = { G: "guards", F: "forwards", C: "centers" }[P.pos] || "his position";
        match = `<div class="mpmatch"><span class="mprank">${r <= 15 ? `${r}${ordSuf(r)}` : `${fewest}${ordSuf(fewest)}`}</span><span>${r <= 15 ? "most" : "fewest"} ${STAT_LBL[st]} allowed<br><span class="dim">${opp} allow ${T[st].toFixed(1)} ${STAT_LBL[st]} a game to ${posName}; league average ${lg[st].toFixed(1)}.</span></span></div>`;
      }
    }
    // best price and alt lines: the book's line, then nearby lines with the model's chance and fair price
    const bk = bookLabel(g.date), alts = ((espnProps[g.date] && espnProps[g.date].props[P.id] && espnProps[g.date].props[P.id].alt) || {})[pl.k] || [];
    const lineRow = (ln, side) => {
      const pr = side === "o" ? pOver(pl.p.d[pl.k], ln) : pUnder(pl.p.d[pl.k], ln);
      const isMain = ln === pl.line, bookAm = isMain ? pl.price : side === "o" && bk === "DraftKings" ? (alts.find((a) => a.line === ln) || {}).o : null;
      const hits = vals.filter((v) => (side === "o" ? v > ln : v < ln)).length;
      return `<tr class="${isMain ? "main" : ""}"><td>${side === "o" ? "Over" : "Under"} ${ln}<div class="dim">${hits} of last ${vals.length}</div></td><td>${pct(pr)}<div class="dim">fair ${american(pr)}</div></td><td>${bookAm != null ? `<b>${fmtAm(bookAm)}</b><div class="dim">${isMain && pl.src === "book" ? bk : isMain ? "no book line" : bk}</div>` : `<span class="dim">–</span>`}</td></tr>`;
    };
    const step = pl.k === "fg3m" || pl.k === "ast" || pl.k === "reb" ? 1 : pl.k === "pra" ? 3 : 2;
    const rungs = [0, 1, 2, 3].map((i) => +(pl.line + (over ? -1 : 1) * i * step).toFixed(1)).filter((ln) => ln > 0);
    const tc = col(P.team), light = (() => { const m_ = String(tc).match(/\d+/g); if (!m_ || m_.length < 3) return false; const [r, g_, b_] = m_.map(Number); return 0.299 * r + 0.587 * g_ + 0.114 * b_ > 160; })(); // team colors come as rgb()
    return `<div class="mpick ${light ? "lighthead" : ""}" style="--tc:${tc}">
      <div class="mphead"><div class="mpname"><span class="pl" data-pid="${P.id}" data-stat="${pl.k}" data-key="${key}">${P.name}</span></div><div class="mpsub">${P.team} ${home ? "vs" : "@"} ${opp} · ${g.start ? tipTime(g.start) : ""}</div></div>
      <div class="mpbody">
        <div class="mpbet"><span>${over ? "Over" : "Under"} ${pl.line}</span> ${S}</div>
        <p class="mpsum">${summary}</p>
        <div class="mptiles"><div><b>${proj.toFixed(1)}</b><span>Projected</span></div><div><b>${Math.round(pl.pr * 100)}%</b><span>Model probability</span></div><div><b>${gradeOf(pl.pr)}</b><span>Grade</span></div></div>
        <h5>Last ${vals.length} games <span class="${hitN >= vals.length / 2 ? "edge-hi" : "dim"}">${hitN} of ${vals.length} ${over ? "over" : "under"}</span></h5>${chart}
        ${match ? `<h5>The matchup</h5>${match}` : ""}
        <h5>Best price &amp; alt lines</h5><table class="mpalts"><tr><th></th><th>Model</th><th>Book</th></tr>${rungs.map((ln) => lineRow(ln, pl.side)).join("")}</table>
        ${pl.price != null ? `<div class="mpev">${priceVsFair(pl.price, pl.pr)}</div>` : `<div class="dim mpev">No ${bk} line posted yet — this uses his season average.</div>`}
        <div class="acts"><button class="add" data-tk="${key}" data-tid="${P.id}" data-ts="${pl.k}" data-tside="${pl.side}" data-tl="${pl.line}">+ Parlay</button></div>
      </div></div>`;
  }
  const ordSuf = (n) => (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  function renderGamePicks() {
    const el = $("gamePicks"); if (!el || !projResult) return;
    const date = $("dateSel").value, g = model.schedule.find((x) => x.date === date && x.away === cur.away && x.home === cur.home) || { away: cur.away, home: cur.home, date };
    if (!logs) loadLogs().then(renderGamePicks);
    const picks = gamePicks(g, projResult, simOpts({}), date, 3);
    el.innerHTML = picks.length ? `<h3 class="sec">Model picks <span class="dim">· the 3 best plays in this game, vs. the ${bookLabel(date)} line (or the player's season average)</span></h3><div class="mpicks">${picks.map(pickCardBig).join("")}</div>`
      : `<h3 class="sec">Model picks</h3><p class="dim">No strong leans in this game — the model sees these players right around their lines.</p>`;
    el.querySelectorAll("button.add[data-tk]").forEach((b) => (b.onclick = () => addLeg(b.dataset.tk, { type: "prop", id: b.dataset.tid, stat: b.dataset.ts, side: b.dataset.tside, line: +b.dataset.tl })));
  }

  // ---------------- today ----------------
  const PLAY_STATS = ["pts", "reb", "ast", "fg3m", "pra"];
  const PLAY_MIN = { pts: 10, reb: 4, ast: 3, fg3m: 1.3, pra: 16 }; // only real prop lines: scorers, rebounders, passers, shooters
  function todayPlays() {
    const out = [];
    for (const x of slate.games) {
      if (x.g.home_score != null) continue;
      for (const p of Object.values(x.res.players)) {
        if (meanOf(p.d.min) < 20) continue;
        let best = null;
        for (const k of PLAY_STATS) {
          const lf = lineFor(p.id, k, x.g.date);
          if (!lf) continue;
          const line = lf.line, user = lf.src !== "avg";
          if (line < 1.5 || (!user && meanOf(p.d[k]) < PLAY_MIN[k])) continue;
          const o = pOver(p.d[k], line), u = pUnder(p.d[k], line), pr = Math.max(o, u);
          if (!best || pr > best.pr) best = { x, p, k, line, user, src: lf.src, book: lf.book, side: o >= u ? "o" : "u", pr, o, u };
        }
        if (best && best.pr >= 0.57) out.push(best);
      }
    }
    out.sort((a, b) => b.pr - a.pr);
    const perTeam = {}, pick = [];
    for (const pl of out) { const t = pl.p.team; if ((perTeam[t] = (perTeam[t] || 0) + 1) <= 2) pick.push(pl); if (pick.length >= 8) break; }
    for (const pl of pick) { // role change: projected minutes far from his season average -> the book line will have moved
      const rs = seasonRows(pl.p.id), pm = meanOf(Array.from(pl.p.d.min));
      pl.role = rs.length >= 3 ? pm - meanOf(rs.map((r) => r[4])) : 0;
    }
    return pick;
  }
  function playCard(pl, compact) {
    const c = conf(pl.pr), key = `${pl.x.g.away}@${pl.x.g.home}`, opp = pl.p.team === pl.x.g.home ? `vs ${pl.x.g.away}` : `@ ${pl.x.g.home}`;
    const why = whyHtml(reasonsFor(pl.p.id, pl.k, pl.side, { g: pl.x.g, res: pl.x.res, rest: pl.x.opts.rest }, pl.line));
    const L10 = (((logs && logs.players && logs.players[pl.p.id]) || []).filter((r) => !r[19])).slice(-10);
    const ov10 = L10.filter((r) => logVal(r, pl.k) > pl.line).length;
    const against = L10.length >= 8 && (pl.side === "u" ? ov10 >= 7 : L10.length - ov10 >= 7);
    const tag = against ? `<div class="against">↯ Goes against his last 10 (${pl.side === "u" ? `${ov10} of ${L10.length} over` : `${L10.length - ov10} of ${L10.length} under`})${basis === "blend" ? " — when that happened in our tracked games, the model was still right about 2 in 3 times" : ""}</div>` : "";
    return `<div class="play"><div class="what"><span class="pl" data-pid="${pl.p.id}" data-stat="${pl.k}" data-key="${key}">${pl.p.name}</span> <span class="dim">${pl.p.team} ${opp}</span></div>
      <div class="what">${pl.side === "o" ? "OVER" : "UNDER"} ${pl.line} ${STAT_LBL[pl.k]}</div>
      <div class="conf"><span class="${c.cls}">${c.label}</span> <span class="stars">${c.stars}</span> · ${both(`${pct(pl.pr)} · fair ${american(pl.pr)} · projection ${meanOf(pl.p.d[pl.k]).toFixed(1)}`, `hits ${inTen(pl.pr)} · projection ${meanOf(pl.p.d[pl.k]).toFixed(1)}`)}${pl.src === "avg" ? ' <span class="dim">· line = his season average</span>' : pl.src === "book" ? ` <span class="dim">· ${bookLabel(slate && slate.date)} line</span>${priceVsFair(pl.side === "o" ? pl.book.o : pl.book.u, pl.pr)}` : ' <span class="dim">· your line</span>'}${!pl.user && Math.abs(pl.role || 0) >= 6 ? ` <span class="st">· ${pl.role > 0 ? "bigger" : "smaller"} role tonight — books will likely adjust this line</span>` : ""}</div>
      ${tag}
      ${compact ? "" : `<div class="why">${why}</div>`}
      <div class="acts" style="margin-top:6px"><button class="add" data-tk="${key}" data-tid="${pl.p.id}" data-ts="${pl.k}" data-tside="${pl.side}" data-tl="${pl.line}">+ Parlay</button></div></div>`;
  }
  // "book -115 vs fair -150": is the sportsbook paying more than the model thinks the bet is worth?
  function priceVsFair(am, p) {
    if (am == null || p == null) return "";
    const ev = p * (decOf(am) - 1) - (1 - p);
    return ` <span class="pvf ${ev > 0.03 ? "edge-hi" : ev < -0.03 ? "edge-lo" : ""}">· book ${fmtAm(am)} vs fair ${american(p)} ${ev > 0.03 ? "(good price)" : ev < -0.03 ? "(book price too short)" : "(about even)"}</span>`;
  }
  function renderToday() {
    if (!slate || !model) return;
    const date = slate.date;
    const all = model.schedule.filter((g) => g.date === date);
    $("todayTitle").textContent = date === todayET() ? "Today" : fmtDay(date);
    if (!logs) { loadLogs().then(renderToday); }
    // favorite players playing on this date
    const favRows = [];
    for (const x of slate.games) for (const id of favs) {
      const p = x.res.players[id];
      if (!p) continue;
      const key = `${x.g.away}@${x.g.home}`, opp = p.team === x.g.home ? `vs ${x.g.away}` : `@ ${x.g.home}`;
      let best = null;
      for (const k of PLAY_STATS) {
        const lf = lineFor(id, k, date), line = lf && lf.line;
        if (line == null || line < 1.5) continue;
        const o = pOver(p.d[k], line), u = pUnder(p.d[k], line);
        if (!best || Math.max(o, u) > best.pr) best = { k, line, o, u, pr: Math.max(o, u) };
      }
      const proj = ["pts", "reb", "ast"].map((k) => `${Math.round(meanOf(p.d[k]))} ${k}`).join(", ");
      favRows.push(`<li><span class="pl" data-pid="${id}" data-key="${key}">${p.name}</span> <span class="dim">${p.team} ${opp}</span> — about ${proj}${best ? ` · pick: ${pickLabel(best.o, best.u).replace(/^(Over|Under)/, `$1 ${best.line} ${STAT_LBL[best.k]}`)}` : ""}</li>`);
    }
    const favOut = [...favs].filter((id) => players[id] && all.some((g) => g.away === players[id].team || g.home === players[id].team) && !slate.games.some((x) => x.res.players[id]));
    for (const id of favOut) favRows.push(`<li>${players[id].name} <span class="st">not playing (marked out)</span></li>`);
    $("todayFav").innerHTML = favs.size ? `<h3 class="sec">Your players</h3>${favRows.length ? `<ul class="favlist">${favRows.join("")}</ul>` : `<p class="dim">None of your favorite players are playing on this date.</p>`}` : "";
    // favorite plays
    const plays = slate.games.length ? todayPlays() : [];
    $("todayPlays").innerHTML = `<h3 class="sec">Model's favorite plays <span class="dim">· strongest leans of the night, best stat per player, vs. the ${bookLabel(date)} line (or his season average)</span></h3>` +
      (plays.length ? `<div class="plays">${plays.map((pl) => playCard(pl)).join("")}</div>` : `<p class="dim">${slate.games.length < all.length ? "Still simulating…" : "No strong leans tonight — the model sees most players right around their averages."}</p>`);
    // game cards
    // double-double watch: tonight's most likely double-doubles (and any real triple-double chances)
    const ddw = [];
    for (const x of slate.games) {
      if (x.g.home_score != null) continue;
      for (const p of Object.values(x.res.players)) if (p.d.dd) ddw.push({ p, x, dd: meanOf(p.d.dd), td: p.d.td ? meanOf(p.d.td) : 0 });
    }
    ddw.sort((a, b) => b.dd - a.dd);
    const ddTop = ddw.filter((r) => r.dd >= 0.3).slice(0, 8), tdTop = ddw.filter((r) => r.td >= 0.05).sort((a, b) => b.td - a.td).slice(0, 3);
    $("todayDD").innerHTML = ddTop.length ? `<h3 class="sec">Double-double watch <span class="dim">· most likely tonight</span></h3><div class="ddwatch">` +
      ddTop.map((r) => { const k_ = `${r.x.g.away}@${r.x.g.home}`; return `<div class="ddw"><span class="pl" data-pid="${r.p.id}" data-key="${k_}">${r.p.name}</span> <span class="dim">${r.p.team}</span><b>${pct(r.dd)}</b><span class="dim">fair ${american(Math.min(0.999, r.dd))}</span><button class="add" data-ddid="${r.p.id}" data-ddkey="${k_}">+ Parlay</button></div>`; }).join("") +
      `</div>${tdTop.length ? `<p class="dim">Triple-double chances: ${tdTop.map((r) => `<span class="pl" data-pid="${r.p.id}" data-key="${r.x.g.away}@${r.x.g.home}">${r.p.name}</span> ${pct(r.td)}`).join(" · ")}</p>` : ""}` : "";
    $("todayDD").querySelectorAll("button[data-ddid]").forEach((b) => (b.onclick = () => addLeg(b.dataset.ddkey, { type: "prop", id: b.dataset.ddid, stat: "dd", side: "o", line: 0.5 })));
    $("todayGames").innerHTML = all.map((g) => {
      const x = slate.games.find((y) => y.g.id === g.id), A = g.away, H = g.home, TA = model.teams[A], TH = model.teams[H];
      const when = g.home_score != null ? `Final: ${A} ${g.away_score} – ${H} ${g.home_score}` : tipTime(g.start);
      if (!x) return `<div class="gcard"><div class="top"><span class="teams">${A} @ ${H}</span><span class="when">${when}</span></div><div class="dim">Simulating…</div></div>`;
      const r = x.res, n = r.n, pH = r.wins.home / n, pA = 1 - pH;
      const fav = pH >= 0.5 ? [H, TH, pH] : [A, TA, pA];
      const sa = Math.round(meanOf(r.away)), sh = Math.round(meanOf(r.home));
      let blow = 0; for (let i = 0; i < n; i++) if (Math.abs(r.home[i] - r.away[i]) >= 15) blow++;
      const flags = [];
      if (x.opts.rest.away === "b2b") flags.push(`${TA.short} on a back-to-back`);
      if (x.opts.rest.home === "b2b") flags.push(`${TH.short} on a back-to-back`);
      if (blow / n >= 0.45) flags.push("blowout risk: starters could sit late");
      if (fav[2] < 0.56) flags.unshift("coin flip");
      const keyLines = (t) => {
        const ps = Object.values(r.players).filter((p) => p.team === t);
        const top = (k) => ps.slice().sort((a, b) => meanOf(b.d[k]) - meanOf(a.d[k]))[0];
        const parts = {};
        for (const k of ["pts", "reb", "ast"]) { const p = top(k); if (p) (parts[p.id] = parts[p.id] || { p, s: [] }).s.push(`~${Math.round(meanOf(p.d[k]))} ${k}`); }
        return Object.values(parts).map((v) => `<span class="pl" data-pid="${v.p.id}" data-key="${A}@${H}">${v.p.short}</span> ${v.s.join(", ")}`).join(" · ");
      };
      const outs = (t) => model.teams[t].players.filter((p) => outFor([t]).has(p.id) && p.min >= 15).map((p) => p.short);
      const oA = outs(A), oH = outs(H);
      const i = slate.games.indexOf(x);
      return `<div class="gcard"><div class="top"><span class="teams"><span class="teamtag" style="background:${col(A)}"></span>${A} @ <span class="teamtag" style="background:${col(H)}"></span>${H}</span><span class="when">${when}</span></div>
        <div class="verdict"><b style="color:${col(fav[0])}">${fav[1].short}</b> win ${both(`${pct(fav[2])} (fair ${american(fav[2])})`, inTen(fav[2]))}${simple ? " times" : ""} · likely score <b>${fav[0] === H ? `${H} ${sh}–${sa}` : `${A} ${sa}–${sh}`}</b> · total ~${sa + sh}</div>
        <div class="bar"><i style="width:${(pA * 100).toFixed(1)}%;background:${col(A)}"></i><i style="width:${(pH * 100).toFixed(1)}%;background:${col(H)}"></i></div>
        ${flags.length ? `<div class="flags">⚠ ${flags.join(" · ")}</div>` : ""}
        <ul><li><b>${A}</b>: ${keyLines(A)}</li><li><b>${H}</b>: ${keyLines(H)}</li></ul>
        ${lastMeetingLine(A, H)}
        ${oA.length || oH.length ? `<div class="out">Out: ${[oA.length ? `${oA.join(", ")} (${A})` : "", oH.length ? `${oH.join(", ")} (${H})` : ""].filter(Boolean).join(" · ")}</div>` : ""}
        <div class="acts"><button data-open="${i}">Props &amp; details</button><button data-watch="${g.id}">Watch it</button>${g.home_score == null ? `<button class="council-btn" data-council="${i}" title="Ask several AIs about this game, with the model's numbers attached">🏛 Ask the Council</button>` : ""}</div></div>`;
    }).join("") || `<p class="dim">No games on this date.</p>`;
    $("todayGames").querySelectorAll("button[data-open]").forEach((b) => (b.onclick = () => openFromSlate(+b.dataset.open)));
    $("todayGames").querySelectorAll("button[data-council]").forEach((b) => (b.onclick = () => {
      const x = slate.games[+b.dataset.council]; if (!x) return;
      askCouncil(`Should I bet ${x.g.away} @ ${x.g.home} tonight? Give your pick for the winner, the spread and the total, and the best player prop in this game. Compare your view with my simulator's numbers.`, gameContext(x));
    }));
    $("todayGames").querySelectorAll("button[data-watch]").forEach((b) => (b.onclick = () => {
      selectGame(model.schedule.find((g) => g.id === b.dataset.watch));
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === "watch"));
      document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("active", p.id === "tab-watch"));
      document.body.dataset.tab = "watch";
      window.scrollTo(0, 0);
    }));
    document.querySelectorAll("#todayPlays button.add").forEach((b) => (b.onclick = () => addLeg(b.dataset.tk, { type: "prop", id: b.dataset.tid, stat: b.dataset.ts, side: b.dataset.tside, line: +b.dataset.tl })));
    $("todayInfo").textContent = `${all.length} game${all.length === 1 ? "" : "s"}` + (slate.games.length < all.length ? ` · simulating ${slate.games.length + 1} of ${all.length}…` : ` · ${slate.n.toLocaleString()} simulations each`);
  }

  // ---------------- AI Council hand-off ----------------
  // Opens Joe's AI Council (jlabianca.github.io/ai-council) with this model's numbers attached.
  // The data rides in the URL hash, so nothing is sent anywhere until a search is run there.
  const COUNCIL_URL = "https://jlabianca.github.io/ai-council/";
  const plain = (h) => { const d = document.createElement("div"); d.innerHTML = String(h || ""); return d.textContent.replace(/\s+/g, " ").trim(); };
  const MODEL_NOTE = "About this model: in backtests it picked about 72% of winners and its margins correlate 0.88 with closing spreads; its prop percentages are calibrated against season-average lines. It does not beat the closing line, so treat gaps vs. the market as reasons to check news, not as bets on their own.";
  function askCouncil(question, context) {
    const payload = { question, context: String(context).slice(0, 7500), source: "Hardwood Sim", ts: Date.now() };
    window.open(COUNCIL_URL + "#handoff=" + encodeURIComponent(JSON.stringify(payload)), "_blank", "noopener");
  }
  function gameContext(x) {
    const { g, res: r, opts } = x, n = r.n, A = g.away, H = g.home, L = [];
    const pH = r.wins.home / n, pA = 1 - pH, ma = meanOf(r.away), mh = meanOf(r.home);
    const margin = Array.from(r.home, (h, j) => h - r.away[j]), total = Array.from(r.home, (h, j) => h + r.away[j]);
    L.push(`${A} @ ${H}, ${plain(fmtDay(g.date))}${g.start ? ", tip " + tipTime(g.start) + " ET" : ""}${g.neutral ? " (neutral site)" : ""}. ${n.toLocaleString()} simulations.`);
    L.push(`Win chance: ${A} ${pct(pA)} (fair ${american(pA)}), ${H} ${pct(pH)} (fair ${american(pH)}).`);
    L.push(`Projected score: ${A} ${ma.toFixed(1)}, ${H} ${mh.toFixed(1)} (total ${(ma + mh).toFixed(1)}). Fair spread: ${H} ${fmtLine(-quant([...margin].sort((a, b) => a - b), 0.5))}.`);
    const gl = gameLines[g.id] || {}, sp = gl.spread != null ? gl.spread : g.home_spread, tl = gl.total != null ? gl.total : g.total;
    if (sp != null) L.push(`Market spread ${H} ${fmtLine(sp)}: ${H} covers ${pct(margin.filter((m) => m + sp > 0).length / n)}, ${A} covers ${pct(margin.filter((m) => m + sp < 0).length / n)}.`);
    if (tl != null) L.push(`Market total ${tl}: over ${pct(total.filter((t) => t > tl).length / n)}, under ${pct(total.filter((t) => t < tl).length / n)}.`);
    const notes = [];
    if (opts.rest.away === "b2b") notes.push(`${A} on the 2nd night of a back-to-back`);
    if (opts.rest.home === "b2b") notes.push(`${H} on the 2nd night of a back-to-back`);
    const blow = margin.filter((m) => Math.abs(m) >= 15).length / n;
    if (blow >= 0.3) notes.push(`${pct(blow)} chance of a 15+ point blowout (starters could sit late)`);
    if (notes.length) L.push("Notes: " + notes.join("; ") + ".");
    for (const t of [A, H]) {
      const ps = Object.values(r.players).filter((p) => p.team === t).sort((a, b) => meanOf(b.d.pts) - meanOf(a.d.pts)).slice(0, 4);
      L.push(`${t} projections: ` + ps.map((p) => `${p.name} ${meanOf(p.d.pts).toFixed(1)} pts / ${meanOf(p.d.reb).toFixed(1)} reb / ${meanOf(p.d.ast).toFixed(1)} ast in ${meanOf(Array.from(p.d.min)).toFixed(0)} min`).join("; ") + ".");
      const outs = model.teams[t].players.filter((p) => outFor([t]).has(p.id) && p.min >= 15).map((p) => p.name);
      if (outs.length) L.push(`${t} out (treated as out in the sim): ${outs.join(", ")}.`);
    }
    const lm = plain(lastMeetingLine(A, H)); if (lm) L.push(lm + ".");
    try {
      const plays = todayPlays().filter((pl) => pl.x === x);
      if (plays.length) L.push("Model's favorite plays in this game:\n" + plays.map((pl) => `- ${pl.p.name} ${pl.side === "o" ? "over" : "under"} ${pl.line} ${STAT_LBL[pl.k]}: ${pct(pl.pr)} (projection ${meanOf(pl.p.d[pl.k]).toFixed(1)}; line is ${pl.src === "book" ? "the sportsbook's" : pl.src === "avg" ? "his season average" : "mine"})`).join("\n"));
    } catch (e) { /* plays need logs; skip if not ready */ }
    L.push(MODEL_NOTE);
    return L.join("\n");
  }
  function slipContext() {
    const text = slipText(); if (!text) return null;
    const L = ["My parlay slip:", text, "", "What my simulator says (same-game legs priced together from the same simulated games):"];
    let P = 1, Pind = 1, priced = true;
    for (const key of Object.keys(sgpByGame)) {
      const legs = sgpByGame[key]; if (!legs.length) continue;
      const r = resultFor(key);
      if (!r) { priced = false; L.push(`- ${key.replace("@", " @ ")}: not simulated yet`); continue; }
      const e = SGP.evaluate(legs, r);
      P *= e.joint; Pind *= e.indep;
      L.push(`- ${key.replace("@", " @ ")}: ` + legs.map((l, i) => `${plain(legText(l, key))} ${pct(e.legs[i].p)}`).join("; ") + (legs.length > 1 ? `; together ${pct(e.joint)}` : ""));
    }
    if (priced) {
      L.push(`All legs hit: ${pct(P)} (fair ${american(P)}). If independent: ${pct(Pind)}; correlation ${(Pind > 0 ? P / Pind : 1).toFixed(2)}x.`);
      const D = SGP.toDecimal($("slipBook").value);
      if (D) L.push(`Book's odds I'd get: ${$("slipBook").value.trim()}; model EV ${((P * D - 1) * 100).toFixed(1)}%.`);
    }
    L.push("", MODEL_NOTE);
    return L.join("\n");
  }

  // ---------------- slate ----------------
  const BREAK_EVEN = 0.5238; // -110
  function slateOpts(g) {
    const teams = [g.away, g.home];
    return { away: g.away, home: g.home, out: [...outFor(teams)], minutes: teamMinutes(teams), neutral: !!g.neutral, basis,
      rest: { away: restCat(g.away, g.date), home: restCat(g.home, g.date) }, seed: 12345 };
  }
  function runSlate() {
    if (!model) return;
    const date = $("dateSel").value, games = model.schedule.filter((g) => g.date === date && model.teams[g.away] && model.teams[g.home]);
    if (!games.length) { $("slateInfo").textContent = "No games on this date."; $("slateOut").classList.add("hidden"); slate = { date, n: 0, games: [] }; renderToday(); return; }
    const n = +$("slateN").value, t0 = performance.now();
    const run = { date, n, games: [] };
    slate = run; slateStale = false;
    $("btnSlate").disabled = true; $("slateProg").style.width = "0%";
    let k = 0;
    const finish = () => {
      run.done = true;
      $("btnSlate").disabled = false; $("slateProg").style.width = "100%";
      $("slateInfo").textContent = `${games.length} games × ${n.toLocaleString()} sims in ${((performance.now() - t0) / 1000).toFixed(1)}s · ${fmtDay(date)}`;
      renderSlate();
      renderToday();
      renderLive();
      renderEdges();
    };
    const store = (g, opts, res) => { calRes(res); if (slate === run) { run.games.push({ g, opts, res }); if (activeTab() === "today") renderToday(); if (activeTab() === "live") renderLive(); } };
    const next = () => {
      if (slate !== run) return; // a newer run started
      if (k >= games.length) return finish();
      const g = games[k], opts = slateOpts(g);
      $("slateInfo").textContent = `simulating ${g.away} @ ${g.home} (${k + 1} of ${games.length})…`;
      try {
        if (!slateWorker) { slateWorker = new Worker("js/worker.js" + VQ); slateWorker.postMessage({ model }); }
        slateWorker.onmessage = (e) => {
          if (e.data.progress != null) $("slateProg").style.width = $("todayProg").style.width = (((k + e.data.progress) / games.length) * 100).toFixed(0) + "%";
          if (e.data.done) { store(g, opts, e.data.result); k++; next(); }
        };
        slateWorker.postMessage({ run: true, opts, n });
      } catch (err) { // no workers: main thread, one game at a time
        setTimeout(() => { store(g, opts, NBASim.summarize(NBASim.simulateMany(model, opts, n))); k++; $("slateProg").style.width = ((k / games.length) * 100).toFixed(0) + "%"; next(); }, 20);
      }
    };
    next();
  }
  function renderSlate() {
    $("slateGame").innerHTML = `<option value="">All games</option>` + slate.games.map((x, i) => `<option value="${i}">${x.g.away} @ ${x.g.home}</option>`).join("");
    $("slateOut").classList.remove("hidden");
    renderSlateGames();
    renderSlateProps();
    renderSlip();
  }
  function renderSlateGames() {
    if (!slate) return;
    const head = `<tr><th>Game</th><th>Tip</th><th>Proj score</th><th>Win %</th><th>Fair ML</th><th>Fair spread</th><th title="Sportsbook spread for the home team, e.g. -4.5">Home spread</th><th>Cover</th><th>Proj total</th><th>Market total</th><th>Over / under</th><th>Add to slip</th></tr>`;
    (fdActive(slate.date) ? Promise.resolve(fd[slate.date].games) : espnLines(slate.date)).then((Ls) => { // fill in the sportsbook spread and total where you haven't typed one
      let ch = false;
      for (const x of slate.games) { const L = Ls[`${x.g.away}@${x.g.home}`]; if (!L) continue; if (x.g.home_spread == null && L.spread != null) { x.g.home_spread = L.spread; ch = true; } if (x.g.total == null && L.total != null) { x.g.total = L.total; ch = true; } }
      if (ch) renderSlateGames();
    });
    $("slateGames").innerHTML = head + slate.games.map((x, i) => {
      const { g, res: r, opts } = x, n = r.n, A = g.away, H = g.home;
      const margin = Array.from(r.home, (h, j) => h - r.away[j]), total = Array.from(r.home, (h, j) => h + r.away[j]);
      const pH = r.wins.home / n, pA = 1 - pH;
      const mSorted = [...margin].sort((a, b) => a - b);
      const gl = gameLines[g.id] || {};
      const sp = gl.spread != null ? gl.spread : g.home_spread, tl = gl.total != null ? gl.total : g.total;
      let cover = "", over = "";
      if (sp != null) { const c = margin.filter((m) => m + sp > 0).length / n, u = margin.filter((m) => m + sp < 0).length / n; cover = edgeCell(c, u, `${H}`, `${A}`); }
      if (tl != null) { const o = total.filter((t) => t > tl).length / n, u = total.filter((t) => t < tl).length / n; over = edgeCell(o, u, "O", "U"); }
      const tag = (t, side) => (opts.rest[side] === "b2b" ? `<span class="tag">B2B</span>` : "");
      const tip = g.home_score != null ? `<span class="dim">final ${g.away_score}-${g.home_score}</span>` : tipTime(g.start);
      return `<tr><td data-i="${i}"><span class="teamtag" style="background:${col(A)}"></span>${A}${tag(A, "away")} @ <span class="teamtag" style="background:${col(H)}"></span>${H}${tag(H, "home")}</td>
        <td>${tip}</td><td>${meanOf(r.away).toFixed(1)}–${meanOf(r.home).toFixed(1)}</td><td>${pct(pA)} / ${pct(pH)}</td><td>${american(pA)} / ${american(pH)}</td>
        <td>${H} ${fmtLine(-quant(mSorted, 0.5))}</td>
        <td><input data-g="${g.id}" data-k="spread" type="number" step="0.5" value="${sp != null ? sp : ""}" placeholder="${H}"></td><td>${cover}</td>
        <td>${meanOf(total).toFixed(1)}</td>
        <td><input data-g="${g.id}" data-k="total" type="number" step="0.5" value="${tl != null ? tl : ""}"></td><td>${over}</td>
        <td class="pl">${slipBtns(x, sp, tl, meanOf(total))}</td></tr>`;
    }).join("");
    $("slateGames").querySelectorAll("button.add").forEach((b) => (b.onclick = () => {
      const leg = { type: b.dataset.t, side: b.dataset.side };
      if (b.dataset.line !== undefined) leg.line = +b.dataset.line;
      addLeg(b.dataset.key, leg);
    }));
    $("slateGames").querySelectorAll("td[data-i]").forEach((td) => (td.onclick = () => openFromSlate(+td.dataset.i)));
    $("slateGames").querySelectorAll("input").forEach((inp) => (inp.onchange = () => {
      const gl = gameLines[inp.dataset.g] || (gameLines[inp.dataset.g] = {});
      gl[inp.dataset.k] = num(inp.value);
      if (inp.dataset.g === curGameId) { $("mSpread").value = gl.spread != null ? gl.spread : ""; $("mTotal").value = gl.total != null ? gl.total : ""; if (projResult) renderProjections(); }
      renderSlateGames();
    }));
  }
  function slipBtns(x, sp, tl, meanTotal) {
    const key = `${x.g.away}@${x.g.home}`, A = x.g.away, H = x.g.home;
    const b = (t, side, label, line, title) => `<button class="add" data-key="${key}" data-t="${t}" data-side="${side}"${line != null ? ` data-line="${line}"` : ""} title="${title}">${label}</button>`;
    const tLine = tl != null ? tl : Math.floor(meanTotal) + 0.5;
    let h = b("ml", "away", `${A}`, null, `${A} moneyline`) + b("ml", "home", `${H}`, null, `${H} moneyline`);
    if (sp != null) h += b("spread", "away", `${A} ${fmtLine(-sp)}`, -sp, `${A} spread`) + b("spread", "home", `${H} ${fmtLine(sp)}`, sp, `${H} spread`);
    h += b("total", "o", `O ${tLine}`, tLine, "game total over") + b("total", "u", `U ${tLine}`, tLine, "game total under");
    return h;
  }
  function edgeCell(p1, p2, l1, l2) {
    const best = p1 >= p2 ? [p1, l1] : [p2, l2];
    const cls = best[0] >= 0.56 ? "edge-hi" : "";
    return `<span class="${cls}">${l1} ${pct(p1)}</span> <span class="dim">· ${l2} ${pct(p2)}</span>`;
  }
  function openFromSlate(i) {
    const x = slate.games[i];
    $("dateSel").value = x.g.date;
    selectGame(x.g);
    const n = String(slate.n);
    if (![...$("nSel").options].some((o) => o.value === n)) $("nSel").insertAdjacentHTML("afterbegin", `<option>${n}</option>`);
    $("nSel").value = n;
    projResult = x.res; projStale = false;
    $("runInfo").textContent = `from the slate run · ${x.res.n.toLocaleString()} games`;
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === "proj"));
    document.querySelectorAll(".pane").forEach((p) => p.classList.toggle("active", p.id === "tab-proj"));
    document.body.dataset.tab = "proj";
    renderProjections();
    window.scrollTo(0, 0);
  }
  function slateRows(k, gi, q) {
    const rows = [];
    slate.games.forEach((x, i) => {
      if (gi !== "" && +gi !== i) return;
      for (const p of Object.values(x.res.players)) {
        const d = p.d[k], m = meanOf(d), min = meanOf(p.d.min);
        if (min < 8 || m < MIN_MEAN[k]) continue;
        if (q && !normName(p.name).includes(q)) continue;
        rows.push({ p, d, m, min, opp: p.team === x.g.away ? x.g.home : x.g.away, home: p.team === x.g.home });
      }
    });
    return rows;
  }
  function lineInfo(p, k, d, m) {
    const key = p.id + "|" + k, user = lines[key] != null;
    const bk = !user && slate ? bookProp(p.id, k, slate.date) : null; // the sportsbook's line, when there is one
    const line = user ? lines[key] : bk ? bk.line : Math.floor(m) + 0.5;
    const o = pOver(d, line), u = pUnder(d, line);
    // edge: vs. the actual price when we have the book's line, otherwise vs. a standard -110
    const be = (am) => (am == null ? BREAK_EVEN : 1 / decOf(am));
    const eo = bk ? o - be(bk.o) : null, eu = bk ? u - be(bk.u) : null;
    const edge = bk ? Math.max(eo, eu) : user ? Math.max(o, u) - BREAK_EVEN : null;
    return { key, user, book: bk, line, o, u, edge, side: bk ? (eo >= eu ? "O" : "U") : o >= u ? "O" : "U" };
  }
  const slateAdd = (x, line, yn) => {
    const key = x.home ? `${x.opp}@${x.p.team}` : `${x.p.team}@${x.opp}`;
    return `<td><button class="add" data-g="${key}" data-id="${x.p.id}" data-side="o" data-line="${line}">${yn ? "Yes" : "O"}</button><button class="add" data-g="${key}" data-id="${x.p.id}" data-side="u" data-line="${line}">${yn ? "No" : "U"}</button></td>`;
  };
  function wireSlateAdd(k) {
    $("slateProps").querySelectorAll("button.add").forEach((b) => (b.onclick = () => {
      const inp = b.closest("tr").querySelector("input");
      addLeg(b.dataset.g, { type: "prop", id: b.dataset.id, stat: k, side: b.dataset.side, line: inp ? +inp.value : +b.dataset.line });
    }));
  }
  function renderSlateProps() {
    if (!slate) return;
    const k = $("slateStat").value, gi = $("slateGame").value, q = normName($("slateSearch").value || "");
    let rows = slateRows(k, gi, q);
    const nameCell = (x) => `<td><span class="pl" data-pid="${x.p.id}" data-stat="${k}" data-key="${x.home ? `${x.opp}@${x.p.team}` : `${x.p.team}@${x.opp}`}">${x.p.name}</span><span class="pos">${x.p.pos}</span></td><td><span class="teamtag" style="background:${col(x.p.team)}"></span>${x.p.team} <span class="dim">${x.home ? "vs" : "@"} ${x.opp}</span></td>`;
    if (k === "dd" || k === "td") {
      rows.sort((a, b) => b.m - a.m);
      $("slateProps").innerHTML = `<tr><th>Player</th><th>Team</th><th>Avg min</th><th>Probability</th><th>Fair yes</th><th>Fair no</th><th>Parlay</th></tr>` +
        rows.map((x) => `<tr>${nameCell(x)}<td>${x.min.toFixed(1)}</td><td>${pct(x.m)}</td><td>${american(x.m)}</td><td>${american(1 - x.m)}</td>${slateAdd(x, 0.5, true)}</tr>`).join("");
      wireSlateAdd(k);
      return;
    }
    rows.forEach((x) => (x.li = lineInfo(x.p, k, x.d, x.m)));
    if ($("slateSort").value === "edge") rows.sort((a, b) => (b.li.edge != null) - (a.li.edge != null) || (b.li.edge || 0) - (a.li.edge || 0) || b.m - a.m);
    else rows.sort((a, b) => b.m - a.m);
    $("slateProps").innerHTML = `<tr><th>Player</th><th>Team</th><th class="adv">Avg min</th><th>Projection</th><th class="adv">Median</th><th class="adv">10th–90th</th><th>Line</th><th>${bookLabel(slate.date)}</th><th class="simp">Model's pick</th><th class="adv">Over</th><th class="adv">Under</th><th class="adv">Fair over</th><th class="adv">Fair under</th><th class="adv">Edge</th><th>Parlay</th></tr>` +
      rows.map((x) => {
        const L = x.li, oc = L.user && L.o >= 0.56 ? "edge-hi" : "", uc = L.user && L.u >= 0.56 ? "edge-lo" : "";
        const e = L.edge == null ? "" : `<span class="${L.edge > 0.035 ? (L.side === "O" ? "edge-hi" : "edge-lo") : L.edge > 0 ? "" : "dim"}">${L.edge > 0 ? "+" : ""}${(L.edge * 100).toFixed(1)}% ${L.side}</span>`;
        return `<tr>${nameCell(x)}<td class="adv">${x.min.toFixed(1)}</td><td>${x.m.toFixed(1)}</td><td class="adv">${quant(x.d, 0.5)}</td><td class="adv">${quant(x.d, 0.1)}–${quant(x.d, 0.9)}</td>
          <td><input data-key="${L.key}" type="number" step="0.5" value="${L.line}"></td><td>${L.book ? `<span class="bookpx">O ${fmtAm(L.book.o)} / U ${fmtAm(L.book.u)}</span>` : `<span class="dim">${L.user ? "your line" : "no line"}</span>`}</td><td class="simp">${pickLabel(L.o, L.u)}</td>
          <td class="adv ${oc}">${pct(L.o)}</td><td class="adv ${uc}">${pct(L.u)}</td><td class="adv">${american(L.o)}</td><td class="adv">${american(L.u)}</td><td class="adv">${e}</td>${slateAdd(x, L.line, false)}</tr>`;
      }).join("");
    wireSlateAdd(k);
    $("slateProps").querySelectorAll("input").forEach((inp) => (inp.onchange = () => {
      if (inp.value === "") delete lines[inp.dataset.key]; else lines[inp.dataset.key] = +inp.value;
      renderSlateProps();
      if (projResult) renderProps();
    }));
  }
  const normName = (x) => String(x).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  const STAT_ALIAS = { pts: "pts", points: "pts", point: "pts", reb: "reb", rebs: "reb", rebounds: "reb", ast: "ast", asts: "ast", assists: "ast",
    "3pm": "fg3m", "3s": "fg3m", threes: "fg3m", "3pt": "fg3m", fg3m: "fg3m", "3ptm": "fg3m", pra: "pra", "p+r+a": "pra", "pts+reb+ast": "pra",
    pr: "pr", "p+r": "pr", "pts+reb": "pr", pa: "pa", "p+a": "pa", "pts+ast": "pa", ra: "ra", "r+a": "ra", "reb+ast": "ra",
    stl: "stl", steals: "stl", blk: "blk", blocks: "blk", stocks: "stocks", "s+b": "stocks", "stl+blk": "stocks", tov: "tov", to: "tov", turnovers: "tov", min: "min", minutes: "min" };
  function findPlayer(name) {
    const q = normName(name);
    if (!q) return null;
    const inSlate = new Set(slate ? slate.games.flatMap((x) => [x.g.away, x.g.home]) : []);
    const all = Object.entries(players).map(([id, p]) => ({ id, ...p, n: normName(p.name) }));
    const pool = (f) => { const a = all.filter(f); const s = a.filter((p) => inSlate.has(p.team)); return s.length ? s : a; };
    let m = pool((p) => p.n === q);
    if (m.length !== 1) m = pool((p) => p.n.includes(q) || q.includes(p.n));
    if (m.length !== 1) { const last = q.split(" ").pop(); m = pool((p) => p.n.split(" ").includes(last) && p.n[0] === q[0]); }
    return m.length === 1 ? m[0] : null;
  }
  function applyPaste() {
    let ok = 0; const bad = [];
    for (const raw of $("pasteBox").value.split(/\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const parts = line.split(/\s*[,\t|]\s*/);
      if (parts.length < 3) { bad.push(line); continue; }
      const val = parseFloat(parts[parts.length - 1]), st = STAT_ALIAS[parts[parts.length - 2].toLowerCase().replace(/\s/g, "")];
      const p = findPlayer(parts.slice(0, parts.length - 2).join(" "));
      if (!p || !st || isNaN(val)) { bad.push(line); continue; }
      lines[p.id + "|" + st] = val; ok++;
    }
    $("pasteInfo").textContent = `${ok} line${ok === 1 ? "" : "s"} applied` + (bad.length ? ` · couldn't read: ${bad.slice(0, 4).join("; ")}${bad.length > 4 ? "…" : ""}` : "");
    if (ok) { $("slateSort").value = "edge"; renderSlateProps(); if (projResult) renderProps(); }
  }
  function slateCsv() {
    if (!slate) return;
    const stats = ["pts", "reb", "ast", "fg3m", "pra", "pr", "pa", "ra", "stl", "blk", "stocks", "tov", "min", "dd", "td"];
    const out = [["date", "game", "player", "team", "opp", "stat", "mean", "median", "p10", "p90", "line", "your_line", "over", "under", "fair_over", "fair_under", "edge"].join(",")];
    for (const k of stats) for (const x of slateRows(k, "", "")) {
      const yn = k === "dd" || k === "td";
      const L = yn ? { line: 0.5, user: false, o: pOver(x.d, 0.5), u: pUnder(x.d, 0.5), edge: null } : lineInfo(x.p, k, x.d, x.m);
      const g = x.home ? `${x.opp}@${x.p.team}` : `${x.p.team}@${x.opp}`;
      out.push([slate.date, g, `"${x.p.name}"`, x.p.team, x.opp, k, x.m.toFixed(3), quant(x.d, 0.5), quant(x.d, 0.1), quant(x.d, 0.9), L.line, L.user ? "yes" : "", L.o.toFixed(4), L.u.toFixed(4), american(L.o), american(L.u), L.edge == null ? "" : L.edge.toFixed(4)].join(","));
    }
    const blob = new Blob([out.join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `hardwood-sim_slate_${slate.date}_${slate.n}sims.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---------------- roster ----------------
  function renderRoster() {
    $("injNote").textContent = (model.injury_source === "espn"
      ? "Players listed Out on ESPN's injury report, or not with the team for its last 3 games, start unchecked. "
      : "The injury report couldn't be loaded for this build, so players who missed their team's last game start unchecked. ") +
      "Toggle anyone in or out, or type projected minutes to override the model (blank = model). Everyone else's minutes and shots re-balance. DEF is each player's defensive rating (points per 100 possessions saved, from play-by-play): it shapes the lineup's defense and who guards whom. Changes apply to both tabs.";
    const block = (t) => {
      const T = model.teams[t];
      const tgt = NBASim.minuteTargets(T.players.filter((p) => !outSet.has(p.id)), minutes);
      const tmap = {}; T.players.filter((p) => !outSet.has(p.id)).forEach((p, i) => (tmap[p.id] = tgt[i]));
      const avg = (v) => (v == null ? "–" : v);
      return `<div class="team"><h3 style="color:${col(t)}">${T.name} <span class="dim">${T.record}</span></h3><div class="hdr"><span></span><span>Player</span><span>Status</span><span>Proj min</span><span>PTS</span><span>REB</span><span>AST</span><span title="Defensive rating: points per 100 possessions the opponent scores less with him on the floor (adjusted plus-minus from play-by-play)">DEF</span></div>` +
        T.players.map((p) => {
          const off = outSet.has(p.id), ov = minutes[p.id] != null;
          const val = off ? "" : ov ? minutes[p.id] : tmap[p.id].toFixed(1);
          return `<label class="${off ? "off" : ""}" title="${(p.inj_note || "").replace(/"/g, "'")}"><input type="checkbox" data-id="${p.id}" ${off ? "" : "checked"}>
          <span><span class="pl" data-pid="${p.id}" data-key="${sgpKey()}">${p.name}</span> <span class="pos">${p.pos}</span></span><span class="st">${p.status || ""}</span>
          <span><input type="number" min="0" max="48" step="1" data-min="${p.id}" class="${ov ? "ovr" : ""}" value="${val}" ${off ? "disabled" : ""}></span>
          <span>${avg(p.avg.pts)}</span><span>${avg(p.avg.reb)}</span><span>${avg(p.avg.ast)}</span>
          <span class="${(p.d || 0) >= 1 ? "dpos" : (p.d || 0) <= -1 ? "dneg" : ""}">${(p.d || 0) > 0 ? "+" : ""}${(p.d || 0).toFixed(1)}</span></label>`;
        }).join("") + "</div>";
    };
    const nEdits = [cur.away, cur.home].reduce((a, t) => a + model.teams[t].players.filter((p) => userOut[p.id] != null || minutes[p.id] != null).length, 0);
    $("rosters").innerHTML = block(cur.away) + block(cur.home) +
      `<div class="resetrow">${nEdits ? `<span class="dim">${nEdits} edit${nEdits > 1 ? "s" : ""} for these teams (kept when you switch games and used by the Slate tab).</span> <button id="btnResetRoster">Reset to model</button>` : ""}</div>`;
    if ($("btnResetRoster")) $("btnResetRoster").onclick = () => {
      for (const t of [cur.away, cur.home]) for (const p of model.teams[t].players) { delete userOut[p.id]; delete minutes[p.id]; }
      outSet = outFor([cur.away, cur.home]);
      changed();
    };
    $("rosters").querySelectorAll("input[type=checkbox]").forEach((c) => (c.onchange = () => {
      const id = c.dataset.id, wantOut = !c.checked;
      if (wantOut === defOut.has(id)) delete userOut[id]; else userOut[id] = wantOut;
      if (wantOut) delete minutes[id];
      outSet = outFor([cur.away, cur.home]);
      changed();
    }));
    $("rosters").querySelectorAll("input[data-min]").forEach((c) => (c.onchange = () => {
      if (c.value === "") delete minutes[c.dataset.min]; else minutes[c.dataset.min] = Math.max(0, Math.min(48, +c.value));
      changed();
    }));
  }
  function changed() {
    projStale = true;
    slateStale = true;
    renderRoster();
    newGame(seed);
  }
  // ---------------- parlay box (on every tab) ----------------
  /* The slip as plain text, one leg per line, worded the way bet-slip bots and sportsbooks read it. */
  function slipText() {
    const nick = (t) => (model.teams[t] ? model.teams[t].name.replace(/^.* /, "") : t);
    const out = [];
    for (const key of Object.keys(sgpByGame)) {
      const [a, h] = key.split("@");
      for (const l of sgpByGame[key]) {
        const tm = l.side === "home" ? h : a, ou = (s) => (s === "o" ? "over" : "under");
        if (l.type === "prop") {
          const nm_ = players[l.id] ? players[l.id].name : "?";
          out.push(l.stat === "dd" || l.stat === "td" ? `${nm_} ${l.stat === "dd" ? "double-double" : "triple-double"}${l.side === "u" ? ": No" : ""}` : `${nm_} ${ou(l.side)} ${l.line} ${STAT_LBL[l.stat]}`);
        } else if (l.type === "ml") out.push(`${nick(tm)} ML`);
        else if (l.type === "spread") out.push(`${nick(tm)} ${fmtLine(l.line)}`);
        else if (l.type === "total") out.push(`${nick(a)} vs ${nick(h)} ${ou(l.side)} ${l.line}`);
        else if (l.type === "ttotal") out.push(`${nick(l.team === "home" ? h : a)} team total ${ou(l.side)} ${l.line}`);
        else if (l.type === "h1total") out.push(`${nick(a)} vs ${nick(h)} 1st half ${ou(l.side)} ${l.line}`);
      }
    }
    return out.join("\n");
  }

  function initDock() {
    let open = false;
    try { open = localStorage.getItem("hw_dock") === "open"; } catch (e) {}
    const set = (o) => {
      open = o;
      $("slipDock").classList.toggle("open", o); document.body.classList.toggle("dockopen", o);
      $("dockHead").setAttribute("aria-expanded", String(o));
      try { localStorage.setItem("hw_dock", o ? "open" : "closed"); } catch (e) {}
    };
    $("dockHead").onclick = () => set(!open);
    $("btnSlipCopy").onclick = () => {
      const t = slipText(); if (!t) { toast("Your slip is empty"); return; }
      (navigator.clipboard ? navigator.clipboard.writeText(t) : Promise.reject()).then(() => toast("Slip copied: paste it to Playbook in Discord, or into any post"), () => { prompt("Copy your slip:", t); });
    };
    $("btnSlipCouncil").onclick = () => {
      const c = slipContext(); if (!c) { toast("Your slip is empty"); return; }
      const nL = Object.values(sgpByGame).reduce((a, l) => a + l.length, 0);
      askCouncil(`Is this ${nL > 1 ? nL + "-leg parlay" : "bet"} worth playing tonight? Check each leg against today's news (injuries, starting lineups, minutes, line moves), say which legs to keep or cut, and compare with my simulator's numbers.`, c);
    };
    $("btnSlipPlaybook").onclick = () => {
      const t = slipText(); if (!t) { toast("Your slip is empty"); return; }
      window.open("https://x.com/intent/post?text=" + encodeURIComponent("@Playbook\n" + t), "_blank", "noopener");
    };
    set(open);
    renderSlip();
  }
  function pulseDock() {
    const d = $("slipDock"); d.classList.remove("pulse"); void d.offsetWidth; d.classList.add("pulse");
  }

  // ---------------- sportsbook lines ----------------
  const BOOK_NAME = { draftkings: "DraftKings", fanduel: "FanDuel", betmgm: "BetMGM", williamhill_us: "Caesars", espnbet: "ESPN BET", betrivers: "BetRivers", fanatics: "Fanatics" };
  let bookProps = null; // data/odds.json: { date, props: { id: { stat: [{book, line, o, u}] } } }
  fetch("data/odds.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((j) => { bookProps = j; if (slate && slate.done) { renderToday(); renderEdges(); } }).catch(() => null);
  const decOf = (am) => (am == null ? null : am > 0 ? 1 + am / 100 : 1 + 100 / -am);
  const fmtAm = (am) => (am == null ? "–" : am > 0 ? "+" + am : String(am));
  /* DraftKings player props, free, from ESPN's odds feed (no key needed). Each line comes as two prices at the same
     number with no over/under label: the first is the over (checked against the matching "X+" milestone price when
     DraftKings posts one, which is the same bet). Loaded for every game on the chosen date; ESPN caches ~14 min. */
  const ESPN_PROP_TYPE = { "Total Points": "pts", "Total Rebounds": "reb", "Total Assists": "ast", "Total 3-Point Field Goals": "fg3m",
    "Total Points, Rebounds, and Assists": "pra", "Total Points and Rebounds": "pr", "Total Points and Assists": "pa", "Total Assists and Rebounds": "ra",
    "Total Steals": "stl", "Total Blocks": "blk" };
  const ESPN_MILESTONE = { pts: "Points Milestones", reb: "Rebounds Milestones", ast: "Assists Milestones", fg3m: "3-Point Field Goals Milestones",
    pra: "Points + Assists + Rebounds Milestones", pr: "Points + Rebounds Milestones", pa: "Points + Assists Milestones", stl: "Steals Milestones", blk: "Blocks Milestones" };
  const espnProps = {}; // date -> { at, loading, props: { athleteId: { stat: [{book, line, o, u}], dd: {yes}, td: {yes} } }, games }
  function loadEspnProps(date) {
    const c = espnProps[date];
    if (c && (c.loading || Date.now() - c.at < 10 * 60e3)) return c.loading || Promise.resolve(c);
    const games = model.schedule.filter((g) => g.date === date && g.home_score == null && g.id);
    const out = { at: Date.now(), props: {}, games: 0 };
    const num = (v) => { const x = parseFloat(String(v).replace(/^\+/, "")); return isFinite(x) ? x : null; };
    const one = (g) => {
      const base = `https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba/events/${g.id}/competitions/${g.id}/odds/100/propBets?limit=1000`;
      const page = (n) => fetch(base + "&page=" + n).then((r) => (r.ok ? r.json() : { items: [] }));
      return page(1).then((j) => (j.pageCount > 1 ? Promise.all(Array.from({ length: Math.min(j.pageCount, 4) - 1 }, (_, i) => page(i + 2))).then((more) => [j, ...more]) : [j])).then((pages) => {
        const items = pages.flatMap((pg) => pg.items || []);
        if (items.length) out.games++;
        const by = {};
        for (const it of items) {
          const a = ((it.athlete && it.athlete.$ref) || "").match(/athletes\/(\d+)/);
          if (!a) continue;
          const t = it.type && it.type.name, price = num(it.odds && it.odds.american && it.odds.american.value);
          const line = num((it.current && it.current.target && it.current.target.value) ?? (it.odds && it.odds.total && it.odds.total.value));
          ((by[a[1]] = by[a[1]] || {})[t] = by[a[1]][t] || []).push({ line, price });
        }
        for (const [aid, types] of Object.entries(by)) {
          const P = (out.props[aid] = out.props[aid] || {});
          for (const [k, t] of Object.entries(ESPN_MILESTONE)) for (const r of types[t] || []) if (r.line != null && r.price != null) ((P.alt = P.alt || {})[k] = P.alt[k] || []).push({ line: r.line - 0.5, o: r.price });
          for (const [t, rows] of Object.entries(types)) {
            if (t === "To Record a Double Double" && rows[0]) P.dd = { yes: rows[0].price };
            if (t === "To Record a Triple Double" && rows[0]) P.td = { yes: rows[0].price };
            const k = ESPN_PROP_TYPE[t];
            if (!k) continue;
            const byLine = {};
            for (const r of rows) if (r.line != null && r.price != null) (byLine[r.line] = byLine[r.line] || []).push(r.price);
            for (const [ln, prices] of Object.entries(byLine)) {
              if (prices.length < 2) continue;
              let [o, u] = prices;
              const mil = (types[ESPN_MILESTONE[k]] || []).find((r) => r.line === Math.ceil(+ln)); // "N+" = over N-0.5
              if (mil && Math.abs(decOf(u) - decOf(mil.price)) < Math.abs(decOf(o) - decOf(mil.price))) [o, u] = [u, o];
              (P[k] = P[k] || []).push({ book: "draftkings", line: +ln, o, u });
            }
          }
        }
      }).catch(() => {});
    };
    const p = Promise.all(games.map(one)).then(() => { out.at = Date.now(); espnProps[date] = out; afterLines(); return out; });
    espnProps[date] = Object.assign(c || { at: 0, props: {} }, { loading: p });
    return p;
  }
  function afterLines() { // new sportsbook lines arrived: refresh everything that judges a line
    if (slate && slate.done) { renderToday(); renderSlateProps(); }
    if (projResult) renderProps();
    renderEdges();
    if (card) renderCard();
  }
  /* ---- FanDuel, from The Odds API, called straight from this browser ----
     The key is saved only in this browser (like the bet-sync token), never in the site's code. Once FanDuel lines
     are loaded for a date, the site uses FanDuel only: props, double-doubles and game lines. Until then it shows
     DraftKings (free via ESPN), labeled as such. Credits: event list free; game lines 3; each prop market 1 per game. */
  const FD_MARKETS = [["player_points", "pts", "Points"], ["player_rebounds", "reb", "Rebounds"], ["player_assists", "ast", "Assists"], ["player_threes", "fg3m", "3-pointers"],
    ["player_points_rebounds_assists", "pra", "Pts+Reb+Ast"], ["player_points_rebounds", "pr", "Pts+Reb"], ["player_points_assists", "pa", "Pts+Ast"], ["player_rebounds_assists", "ra", "Reb+Ast"],
    ["player_steals", "stl", "Steals"], ["player_blocks", "blk", "Blocks"], ["player_double_double", "dd", "Double-double"]];
  let fdCfg = null; try { fdCfg = JSON.parse(localStorage.getItem("hw_fd") || "null"); } catch (e) {}
  const fd = {}; // date -> { at, games: { "A@H": {...} }, props: { id: { stat: [{book,line,o,u}], dd: {yes} } }, credits, err }
  try { const c = JSON.parse(localStorage.getItem("hw_fd_cache") || "null"); if (c && c.date && c.v === 2) fd[c.date] = c.data; } catch (e) {} // v2: pre-game lines only
  const nameKey = (n) => String(n).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[.'`]/g, "").replace(/\b(jr|sr|ii|iii|iv|v)\b/g, "").replace(/[^a-z]+/g, " ").trim();
  function fdActive(date) { return !!(fdCfg && fd[date] && !fd[date].err && (Object.keys(fd[date].props).length || Object.keys(fd[date].games).length)); }
  async function loadFanDuel(date, force) {
    if (!fdCfg || !model) return;
    const c = fd[date];
    if (!force && c && (c.loading || Date.now() - c.at < (fdCfg.every || 90) * 60e3)) return;
    const out = { at: Date.now(), games: {}, props: {}, credits: null, err: null, loading: true };
    fd[date] = Object.assign(c || {}, { loading: true });
    renderFdBox("Loading FanDuel lines…");
    const API = "https://api.the-odds-api.com/v4/sports/basketball_nba";
    const get = async (path, q) => {
      const r = await fetch(`${API}${path}?apiKey=${encodeURIComponent(fdCfg.key)}&${q || ""}`, { cache: "no-store" });
      const left = r.headers.get("x-requests-remaining"); if (left != null) out.credits = +left;
      if (r.status === 401) throw new Error("The Odds API didn't accept the key");
      if (r.status === 429) throw new Error("out of Odds API credits for this month (or too many requests)");
      if (!r.ok) throw new Error("The Odds API answered " + r.status);
      return r.json();
    };
    try {
      // match teams by nickname ("Clippers"): the full names differ between sources ("LA" vs "Los Angeles Clippers")
      const nick = (n) => String(n).trim().split(/\s+/).pop().toLowerCase();
      const byNick = {}; for (const [ab, t] of Object.entries(model.teams)) byNick[nick(t.name)] = ab;
      const byName = new Proxy({}, { get: (_, n) => byNick[nick(n)] });
      const etDate = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      // pre-game lines only: once a game tips off, The Odds API returns live in-game prices, which the model's
      // pre-game projections can't be compared with
      const notStarted = (e) => Date.parse(e.commence_time) > Date.now();
      const events = (await get("/events")).filter((e) => etDate(e.commence_time) === date && notStarted(e) && byName[e.home_team] && byName[e.away_team]);
      if (events.length) {
        // game lines for the whole slate in one call
        const gl = await get("/odds", "regions=us&markets=h2h,spreads,totals&oddsFormat=american&bookmakers=fanduel");
        for (const e of gl) {
          const A = byName[e.away_team], H = byName[e.home_team]; if (!A || !H || etDate(e.commence_time) !== date || !notStarted(e)) continue;
          const bk = (e.bookmakers || []).find((b) => b.key === "fanduel"); if (!bk) continue;
          const L = { provider: "FanDuel" }, mk = (k) => (bk.markets || []).find((m) => m.key === k);
          const ml = mk("h2h"), sp = mk("spreads"), tot = mk("totals");
          if (ml) for (const o of ml.outcomes) { if (o.name === e.home_team) L.mlH = o.price; if (o.name === e.away_team) L.mlA = o.price; }
          if (sp) for (const o of sp.outcomes) { if (o.name === e.home_team) { L.spread = o.point; L.spH = o.price; } if (o.name === e.away_team) L.spA = o.price; }
          if (tot) for (const o of tot.outcomes) { if (/over/i.test(o.name)) { L.total = o.point; L.ovP = o.price; } else L.unP = o.price; }
          out.games[`${A}@${H}`] = L;
        }
        // player props, one call per game for the markets you picked
        const keys = (fdCfg.markets && fdCfg.markets.length ? fdCfg.markets : ["player_points"]).join(",");
        const ids = {}; for (const e of events) for (const t of [byName[e.away_team], byName[e.home_team]]) for (const p of model.teams[t].players) (ids[e.id] = ids[e.id] || {})[nameKey(p.name)] = p.id;
        for (const e of events) {
          const j = await get(`/events/${e.id}/odds`, `regions=us&markets=${keys}&oddsFormat=american&bookmakers=fanduel`);
          const bk = (j.bookmakers || []).find((b) => b.key === "fanduel"); if (!bk) continue;
          for (const m of bk.markets || []) {
            const stat = (FD_MARKETS.find((x) => x[0] === m.key) || [])[1]; if (!stat) continue;
            const rows = {};
            for (const o of m.outcomes || []) {
              const id = ids[e.id][nameKey(o.description || "")]; if (!id) continue;
              if (stat === "dd") { if (/yes/i.test(o.name)) (out.props[id] = out.props[id] || {}).dd = { yes: o.price }; continue; }
              if (o.point == null) continue;
              const r = (rows[id + "|" + o.point] = rows[id + "|" + o.point] || { id, book: "fanduel", line: o.point });
              r[/over/i.test(o.name) ? "o" : "u"] = o.price;
            }
            for (const r of Object.values(rows)) { const P = (out.props[r.id] = out.props[r.id] || {}); (P[stat] = P[stat] || []).push({ book: "fanduel", line: r.line, o: r.o, u: r.u }); }
          }
        }
      }
    } catch (e) { out.err = e.message || String(e); }
    out.loading = false; out.at = Date.now();
    if (!out.err && c && c.games) { // games that tipped off since the last load keep their pre-game lines
      for (const [k, L] of Object.entries(c.games)) if (!out.games[k]) out.games[k] = L;
      for (const [id, P] of Object.entries(c.props || {})) if (!out.props[id]) out.props[id] = P;
    }
    fd[date] = out;
    if (!out.err) try { localStorage.setItem("hw_fd_cache", JSON.stringify({ v: 2, date, data: out })); } catch (e) {}
    if (edgeLinesDate === date && fdActive(date)) edgeLines = out.games;
    renderFdBox(); afterLines();
  }
  // while the page is open, look again for newly posted lines (DraftKings via ESPN every ~10 min; FanDuel on your
  // reload setting), so players whose lines weren't up yet switch from their season average to the book's line
  setInterval(() => { if (!model || document.hidden) return; const d = $("dateSel").value; loadEspnProps(d); loadFanDuel(d); }, 5 * 60e3);
  function renderFdBox(busy) {
    const el = $("fdBox"); if (!el) return;
    const date = $("dateSel").value, c = fd[date];
    if (!fdCfg) {
      el.innerHTML = `<b>Use FanDuel lines</b> <span class="dim">— showing DraftKings (free) until you add a key.</span>
        <div class="syncform"><input id="fdKey" type="password" placeholder="The Odds API key" autocomplete="off" spellcheck="false"> <button id="fdGo" class="primary">Use FanDuel</button></div>
        <details><summary>How to get a key (2 minutes, free)</summary><ol><li>Go to the-odds-api.com and sign up for the free Starter plan (500 credits a month). The key arrives by email.</li><li>Paste it above and press Use FanDuel. Do the same on your phone.</li></ol>
        <p class="dim">The key is saved only in this browser. Each time lines load it costs about 3 credits for game lines plus 1 per game for each prop market you pick: on a 10-game night with just Points that's about 13. The free plan covers Points once or twice a day; the $30 plan (20,000 credits) covers every market and frequent refreshes.</p></details>`;
      $("fdGo").onclick = () => { const k = $("fdKey").value.trim(); if (k.length < 20) { toast("That doesn't look like an Odds API key"); return; } fdCfg = { key: k, markets: ["player_points"], every: 120 }; try { localStorage.setItem("hw_fd", JSON.stringify(fdCfg)); } catch (e) {} loadFanDuel(date, true); };
      return;
    }
    const nP = c && c.props ? Object.keys(c.props).length : 0, nG = c && c.games ? Object.keys(c.games).length : 0;
    const status = busy || (c && c.err ? `<span class="edge-lo">FanDuel problem: ${c.err}</span>` : c && c.at ? `FanDuel: ${nG} games, ${nP} players · loaded ${new Date(c.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}${c.credits != null ? ` · ${c.credits} credits left this month` : ""}` : "FanDuel: not loaded for this date yet");
    const perLoad = 3 + (fdCfg.markets.length || 1) * (model.schedule.filter((g) => g.date === date && g.home_score == null).length || 10);
    el.innerHTML = `<b>Sportsbook: FanDuel</b> · ${status} <button id="fdNow">Reload</button> <button id="fdOff">Remove key</button>
      <details><summary>Markets and refresh (about ${perLoad} credits per load tonight)</summary><div class="fdmk">${FD_MARKETS.map(([k, , t]) => `<label><input type="checkbox" value="${k}" ${fdCfg.markets.includes(k) ? "checked" : ""}> ${t}</label>`).join("")}</div>
      <label>Reload on its own every <select id="fdEvery">${[[60, "hour"], [120, "2 hours"], [240, "4 hours"], [100000, "never (Reload button only)"]].map(([v, t]) => `<option value="${v}" ${+fdCfg.every === v ? "selected" : ""}>${t}</option>`).join("")}</select></label></details>`;
    $("fdNow").onclick = () => loadFanDuel(date, true);
    $("fdOff").onclick = () => { fdCfg = null; try { localStorage.removeItem("hw_fd"); localStorage.removeItem("hw_fd_cache"); } catch (e) {} for (const d in fd) delete fd[d]; edgeLinesDate = null; renderFdBox(); afterLines(); };
    el.querySelectorAll(".fdmk input").forEach((cb) => (cb.onchange = () => { fdCfg.markets = [...el.querySelectorAll(".fdmk input:checked")].map((x) => x.value); try { localStorage.setItem("hw_fd", JSON.stringify(fdCfg)); } catch (e) {} renderFdBox(); }));
    $("fdEvery").onchange = () => { fdCfg.every = +$("fdEvery").value; try { localStorage.setItem("hw_fd", JSON.stringify(fdCfg)); } catch (e) {} };
  }
  /* Every book line we have for a player and stat on a date. With FanDuel loaded: FanDuel only. Otherwise DraftKings via
     ESPN, plus anything the optional Odds API file had. */
  function ddBook(id, k, date) { // "yes" price for a double-double / triple-double
    date = date || $("dateSel").value;
    if (fdActive(date)) { const P = fd[date].props[id]; return P && P[k] ? P[k].yes : null; }
    const e = espnProps[date];
    return e && e.props[id] && e.props[id][k] ? e.props[id][k].yes : null;
  }
  function bookLabel(date) { return fdActive(date || $("dateSel").value) ? "FanDuel" : "DraftKings"; }
  function bookRows(id, k, date) {
    if (fdActive(date)) return (fd[date].props[id] && fd[date].props[id][k]) || [];
    const a = bookProps && bookProps.date === date && bookProps.props && bookProps.props[id] && bookProps.props[id][k] || [];
    const e = espnProps[date] && espnProps[date].props[id] && espnProps[date].props[id][k] || [];
    return a.concat(e.filter((r) => !a.some((x) => x.book === r.book && x.line === r.line)));
  }
  /* One consensus line per player and stat: the line most books hang, with the best over and under price at it. */
  function bookProp(id, k, date) {
    const rows = bookRows(id, k, date), cnt = {};
    if (!rows.length) return null;
    for (const r of rows) cnt[r.line] = (cnt[r.line] || 0) + 1;
    const line = +Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a] || Math.abs(a - meanOf(rows.map((r) => r.line))) - Math.abs(b - meanOf(rows.map((r) => r.line))))[0];
    const at = rows.filter((r) => r.line === line);
    const best = (s) => at.filter((r) => r[s] != null).sort((a, b) => decOf(b[s]) - decOf(a[s]))[0];
    const bo = best("o"), bu = best("u");
    const med = (s) => { const v = at.map((r) => r[s]).filter((x) => x != null).map(decOf).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : null; };
    const mo = med("o"), mu = med("u");
    return { line, books: at.length, o: bo && bo.o, oBook: bo && bo.book, u: bu && bu.u, uBook: bu && bu.book, fairO: mo && mu ? (1 / mo) / (1 / mo + 1 / mu) : null };
  }
  /* The line to judge a prop against: yours if you typed one, else the sportsbook's, else his season average. */
  function lineFor(id, k, date) {
    const key = id + "|" + k;
    if (lines[key] != null) return { line: lines[key], src: "you" };
    const b = bookProp(id, k, date);
    if (b) return { line: b.line, src: "book", book: b };
    const s = standinLine(id, k, date);
    return s == null ? null : { line: s, src: "avg" };
  }
  // game lines straight from ESPN's scoreboard (their sportsbook partner's line), fetched in the browser
  const gameLinesCache = {};
  function espnLines(date) {
    const c = gameLinesCache[date];
    if (c && Date.now() - c.at < 5 * 60e3) return c.p;
    const p = fetch(ESPN + "scoreboard?dates=" + date.replace(/-/g, ""), { cache: "no-store" }).then((r) => r.json()).then((j) => {
      const out = {};
      for (const e of j.events || []) {
        const comp = e.competitions[0], tm = (s) => (comp.competitors.find((x) => x.homeAway === s) || {}).team || {};
        const A = tm("away").abbreviation, H = tm("home").abbreviation, o = (comp.odds || [])[0];
        if (!o) continue;
        const nm = (v) => { if (v == null) return null; const s = String(v).trim().replace(/^[ou]/i, ""); if (/^(even|ev|pk)$/i.test(s)) return /pk/i.test(s) ? 0 : 100; const x = parseFloat(s); return isFinite(x) ? x : null; };
        const cl = (x) => (x ? x.close || x.current || x.open || {} : {});
        const L = { provider: (o.provider && o.provider.name) || "ESPN" };
        if (o.pointSpread && o.pointSpread.home) { L.spread = nm(cl(o.pointSpread.home).line); L.spH = nm(cl(o.pointSpread.home).odds); L.spA = nm(cl(o.pointSpread.away).odds); }
        if (L.spread == null && o.details) { const m = /^(\w+)\s+([-+]?\d+(\.\d+)?)/.exec(o.details); if (m) L.spread = m[1] === H ? +m[2] : -m[2]; else if (/even|pk/i.test(o.details)) L.spread = 0; }
        if (o.total && o.total.over) { L.total = nm(cl(o.total.over).line); L.ovP = nm(cl(o.total.over).odds); L.unP = nm(cl(o.total.under).odds); }
        if (L.total == null && o.overUnder != null) L.total = nm(o.overUnder);
        if (o.moneyline) { L.mlH = nm(cl(o.moneyline.home).odds); L.mlA = nm(cl(o.moneyline.away).odds); }
        if (L.mlH == null && o.homeTeamOdds) { L.mlH = nm(o.homeTeamOdds.moneyLine); L.mlA = nm(o.awayTeamOdds && o.awayTeamOdds.moneyLine); }
        if (L.spread != null) { if (L.spH == null) L.spH = -110; if (L.spA == null) L.spA = -110; }
        if (L.total != null) { if (L.ovP == null) L.ovP = -110; if (L.unP == null) L.unP = -110; }
        out[`${A}@${H}`] = L;
      }
      return out;
    }).catch(() => ({}));
    gameLinesCache[date] = { at: Date.now(), p };
    return p;
  }

  // ---------------- edges ----------------
  let edgeLines = {}, edgeLinesDate = null;
  /* Every bet with a price on it tonight, with the model's chance, the book's (no-vig) chance and expected value. */
  function edgeRows() {
    const es = edgeSlateNow(), out = [], date = es.date;
    const add = (key, leg, am, fair, res, src) => {
      const D = decOf(am); if (!D) return;
      const e = SGP.evaluate([leg], res).legs[0], lose = 1 - e.p - e.push;
      out.push({ key, leg, am, src, p: e.p, push: e.push, fair, ev: e.p * (D - 1) - lose, edge: fair != null ? e.p / (1 - e.push || 1) - fair : null });
    };
    const twoWay = (a, b) => { const x = decOf(a), y = decOf(b); return x && y ? [(1 / x) / (1 / x + 1 / y), (1 / y) / (1 / x + 1 / y)] : [null, null]; };
    for (const x of es.games) {
      if (x.g.home_score != null) continue;
      const key = `${x.g.away}@${x.g.home}`, L = edgeLines[key], r = x.res;
      if (L) {
        const src = L.provider;
        if (L.mlH != null && L.mlA != null) { const [fh, fa] = twoWay(L.mlH, L.mlA); add(key, { type: "ml", side: "home" }, L.mlH, fh, r, src); add(key, { type: "ml", side: "away" }, L.mlA, fa, r, src); }
        if (L.spread != null) { const [fh, fa] = twoWay(L.spH, L.spA); add(key, { type: "spread", side: "home", line: L.spread }, L.spH, fh, r, src); add(key, { type: "spread", side: "away", line: -L.spread }, L.spA, fa, r, src); }
        if (L.total != null) { const [fo, fu] = twoWay(L.ovP, L.unP); add(key, { type: "total", side: "o", line: L.total }, L.ovP, fo, r, src); add(key, { type: "total", side: "u", line: L.total }, L.unP, fu, r, src); }
      }
      for (const p of Object.values(r.players)) {
        for (const k of Object.keys(STAT_LBL)) {
          if (!p.d[k] || k === "dd" || k === "td") continue;
          const b = bookProp(p.id, k, date);
          if (!b) continue;
          if (b.o != null) add(key, { type: "prop", id: p.id, stat: k, side: "o", line: b.line }, b.o, b.fairO, r, BOOK_NAME[b.oBook] || b.oBook);
          if (b.u != null) add(key, { type: "prop", id: p.id, stat: k, side: "u", line: b.line }, b.u, b.fairO == null ? null : 1 - b.fairO, r, BOOK_NAME[b.uBook] || b.uBook);
        }
        // double-doubles: only when DraftKings itself gives him a real shot (+400 or shorter). On long shots the model's
        // chance hasn't been checked against results, and its gaps there are more likely its own error than value.
        for (const k of ["dd", "td"]) { const am = ddBook(p.id, k, date); if (am != null && am <= 400 && p.d[k]) add(key, { type: "prop", id: p.id, stat: k, side: "o", line: 0.5 }, am, null, r, bookLabel(date)); }
      }
    }
    return out.sort((a, b) => b.ev - a.ev);
  }
  /* Edges always uses the blended stats (this season with last season faded in), whatever the Stats menu says:
     in testing it agreed with the sportsbooks far better and fewer of its "edges" were noise. When the menu is
     already on blended, it shares the Today/Slate simulations; otherwise it runs its own set. */
  const EDGE_BASIS = "blend";
  let edgeSlate = null, edgeWorker = null;
  function edgeKey(date) {
    const games = model.schedule.filter((g) => g.date === date && model.teams[g.away] && model.teams[g.home]);
    return `${date}|${$("slateN").value}|${[...outFor(games.flatMap((g) => [g.away, g.home]))].sort().join(",")}|${JSON.stringify(minutes)}`;
  }
  function edgeSlateNow() { return basis === EDGE_BASIS ? slate : edgeSlate; }
  function runEdgeSlate(date) {
    const games = model.schedule.filter((g) => g.date === date && model.teams[g.away] && model.teams[g.home]);
    const n = +$("slateN").value, run = { date, key: edgeKey(date), n, games: [], done: false, prog: 0 };
    edgeSlate = run;
    let k = 0;
    const next = () => {
      if (edgeSlate !== run) return;
      if (k >= games.length) { run.done = true; renderEdges(); return; }
      const g = games[k], opts = Object.assign(slateOpts(g), { basis: EDGE_BASIS });
      const store = (res) => { calRes(res); if (edgeSlate === run) { run.games.push({ g, opts, res }); k++; run.prog = k / games.length; next(); } };
      try {
        if (!edgeWorker) { edgeWorker = new Worker("js/worker.js" + VQ); edgeWorker.postMessage({ model }); }
        edgeWorker.onmessage = (e) => {
          if (e.data.progress != null) { run.prog = (k + e.data.progress) / games.length; const el = $("edgeProg"); if (el) el.textContent = Math.round(run.prog * 100) + "%"; }
          if (e.data.done) store(e.data.result);
        };
        edgeWorker.postMessage({ run: true, opts, n });
      } catch (err) { setTimeout(() => store(NBASim.summarize(NBASim.simulateMany(model, opts, n))), 20); }
    };
    if (!games.length) { run.done = true; return; }
    next();
  }
  function renderEdges() {
    if (activeTab() !== "edges" || !model) return;
    const date = $("dateSel").value;
    if (basis === EDGE_BASIS) { if (!slate || slateStale || slate.date !== date) runSlate(); }
    else if (!edgeSlate || edgeSlate.key !== edgeKey(date)) runEdgeSlate(date);
    const es = edgeSlateNow();
    if (fdActive(date)) { edgeLines = fd[date].games; edgeLinesDate = date; }
    else if (edgeLinesDate !== date) { edgeLinesDate = date; edgeLines = {}; espnLines(date).then((l) => { if (!fdActive(date)) { edgeLines = l; renderEdges(); } }); }
    loadFanDuel(date);
    loadEspnProps(date);
    const nGame = Object.keys(edgeLines).length, ep = espnProps[date];
    const nProp = new Set([...(bookProps && bookProps.date === date ? Object.keys(bookProps.props || {}) : []), ...(ep && ep.props ? Object.keys(ep.props) : [])]).size;
    const oddsApi = bookProps && bookProps.date === date && bookProps.props && Object.keys(bookProps.props).length;
    const fdOn = fdActive(date);
    const propNote = fdOn ? `FanDuel: ${Object.keys(fd[date].games).length} games, props for ${Object.keys(fd[date].props).length} players` : nProp ? `DraftKings props for ${nProp} players (via ESPN)` : ep && ep.loading ? "loading DraftKings player props…" : "no player prop lines posted for this date yet";
    $("edgeInfo").innerHTML = fdOn ? propNote : `DraftKings game lines (ESPN) for ${nGame} game${nGame === 1 ? "" : "s"} · ${propNote}`;
    if (!es || es.date !== date || !es.done) { $("edgeBody").innerHTML = `<p class="dim">Simulating the games on ${fmtDay(date)} with blended stats… <span id="edgeProg">${es === slate ? $("todayProg").style.width || "" : Math.round(((es && es.prog) || 0) * 100) + "%"}</span></p>`; return; }
    const kind = $("edgeKind").value, minE = +$("edgeMin").value;
    let rows = edgeRows().filter((r) => (kind === "all" || (kind === "props") === (r.leg.type === "prop")) && r.ev >= minE);
    const shown = rows.slice(0, 60);
    if (!shown.length) { $("edgeBody").innerHTML = `<p class="dim">${nGame || nProp ? "Nothing clears that bar right now." : "No sportsbook lines found for this date yet."}</p>`; return; }
    $("edgeBody").innerHTML = `<div class="ltable"><table class="edges"><tr><th>Bet</th><th>Price</th><th class="adv">Model</th><th class="adv">Book (no-vig)</th><th>Edge</th><th>Value per $100</th><th></th></tr>` + shown.map((r, i) => {
      const g = r.key.replace("@", " @ ");
      const plain = `model ${inTen(r.p)}, the price pays like ${inTen(1 / decOf(r.am))}`;
      return `<tr><td>${r.leg.type === "prop" ? `<span class="pl" data-pid="${r.leg.id}" data-stat="${r.leg.stat}" data-key="${r.key}">${legText(r.leg, r.key)}</span>` : legText(r.leg, r.key)} <span class="dim">${g}</span></td>
        <td>${fmtAm(r.am)} <span class="dim">${r.src || ""}</span></td><td class="adv">${pct(r.p)}${r.push >= 0.02 ? ` <span class="dim">push ${pct(r.push)}</span>` : ""}</td><td class="adv">${r.fair == null ? "–" : pct(r.fair)}</td>
        <td><span class="${r.edge >= 0.03 ? "edge-hi" : r.edge < 0 ? "edge-lo" : ""}">${r.edge == null ? "–" : (r.edge >= 0 ? "+" : "") + (r.edge * 100).toFixed(1) + "%"}</span><span class="simp dim"> ${plain}</span>${(r.edge != null && r.edge >= 0.15) || r.ev >= 0.4 ? `<div class="st">⚠ gap this big: check the news first, the book may know something (injury, role change), or the model may be off</div>` : ""}</td>
        <td><b class="${r.ev > 0 ? "edge-hi" : "edge-lo"}">${r.ev >= 0 ? "+" : "−"}$${Math.abs(r.ev * 100).toFixed(1)}</b></td>
        <td class="acts"><button class="add" data-i="${i}">+ Parlay</button> <button class="logb" data-i="${i}">Log bet</button></td></tr>`;
    }).join("") + `</table></div><p class="note">Edge = model chance minus the book's chance once its built-in margin (the vig) is removed. Value per $100 = what a $100 bet at this price wins or loses on average if the model is right. Even good models are wrong a lot on single games: look for edges of several percent, and treat small ones as noise.</p>`;
    $("edgeBody").querySelectorAll("button.add").forEach((b) => (b.onclick = () => { const r = shown[+b.dataset.i]; addLeg(r.key, r.leg); }));
    $("edgeBody").querySelectorAll("button.logb").forEach((b) => (b.onclick = () => { const r = shown[+b.dataset.i]; openBetForm([{ key: r.key, leg: r.leg }], r.am, r.p, es.date); }));
    $("edgeBody").querySelectorAll(".pl[data-pid]").forEach((s) => (s.onclick = () => openPlayer(s.dataset.pid, s.dataset.stat, s.dataset.key)));
  }

  // ---------------- bet log ----------------
  let bets = [];
  try { bets = JSON.parse(localStorage.getItem("hw_bets") || "[]"); } catch (e) {}
  let betsDeleted = {}; // id -> when it was deleted, so a delete on one device removes it everywhere
  try { betsDeleted = JSON.parse(localStorage.getItem("hw_bets_del") || "{}"); } catch (e) {}
  const saveBets = (fromSync) => {
    try { localStorage.setItem("hw_bets", JSON.stringify(bets)); localStorage.setItem("hw_bets_del", JSON.stringify(betsDeleted)); } catch (e) { toast("Couldn't save: browser storage is full or blocked"); }
    if (!fromSync) syncSoon();
  };
  const touched = (b) => b.updated || Date.parse(b.at) || 0;

  /* ---- sync across devices through a private GitHub repo ----
     Each device stores a GitHub token (fine-grained, contents read/write on ONE private repo) in this browser
     only. The bet log lives in that repo as bets.json; every change is merged with what's there, bet by bet. */
  const SYNC_FILE = "bets.json";
  let sync = null; try { sync = JSON.parse(localStorage.getItem("hw_sync") || "null"); } catch (e) {}
  let syncTimer = null, syncBusy = false, syncAgain = false, syncState = { at: null, err: null };
  const gh = (path, init) => fetch("https://api.github.com" + path, Object.assign({ cache: "no-store" }, init, {
    headers: Object.assign({ Accept: "application/vnd.github+json", Authorization: "Bearer " + sync.token, "X-GitHub-Api-Version": "2022-11-28" }, (init || {}).headers || {}) }));
  const b64enc = (str) => btoa(unescape(encodeURIComponent(str)));
  const b64dec = (str) => decodeURIComponent(escape(atob(str.replace(/\s/g, ""))));
  function mergeBets(remote) {
    const del = Object.assign({}, remote.deleted || {});
    for (const [id, t] of Object.entries(betsDeleted)) del[id] = Math.max(del[id] || 0, t);
    const byId = {};
    for (const b of (remote.bets || []).concat(bets)) { if (!b || !b.id) continue; if (!byId[b.id] || touched(b) > touched(byId[b.id])) byId[b.id] = b; }
    const out = Object.values(byId).filter((b) => !(del[b.id] >= touched(b))).sort((a, b) => (a.at < b.at ? 1 : -1));
    const cutoff = Date.now() - 400 * 864e5; // forget very old delete markers
    for (const id in del) if (del[id] < cutoff) delete del[id];
    return { bets: out, deleted: del };
  }
  function syncSoon() { if (!sync) return; clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, 1200); }
  async function syncNow() {
    if (!sync) return;
    if (syncBusy) { syncAgain = true; return; }
    syncBusy = true; syncState.err = null; renderSyncBox("Syncing…");
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const path = `/repos/${sync.owner}/${sync.repo}/contents/${SYNC_FILE}`;
        const r = await gh(path);
        let remote = { bets: [], deleted: {} }, sha;
        if (r.status === 200) { const j = await r.json(); sha = j.sha; remote = JSON.parse(b64dec(j.content) || "{}"); }
        else if (r.status === 404) { const rr = await gh(`/repos/${sync.owner}/${sync.repo}`); if (rr.status === 404) throw new Error(`can't see the repo ${sync.owner}/${sync.repo}: create it (private) and give the token access to it`); }
        else if (r.status === 401) throw new Error("GitHub didn't accept the token (expired or revoked?): connect again with a new one");
        else if (r.status === 403) throw new Error("the token can't read that repo: give it Contents read and write on " + sync.repo);
        else throw new Error("GitHub answered " + r.status);
        const merged = mergeBets(remote), before = JSON.stringify(bets);
        bets = merged.bets; betsDeleted = merged.deleted; saveBets(true);
        if (JSON.stringify(bets) !== before && activeTab() === "bets") renderBets();
        const body = JSON.stringify({ app: "hardwood-sim", updated: new Date().toISOString(), bets: merged.bets, deleted: merged.deleted }, null, 1);
        if (r.status === 200 && JSON.stringify(remote.bets || []) === JSON.stringify(merged.bets) && JSON.stringify(remote.deleted || {}) === JSON.stringify(merged.deleted)) break; // nothing new to upload
        const w = await gh(path, { method: "PUT", body: JSON.stringify({ message: `bets: ${merged.bets.length} logged`, content: b64enc(body), sha }) });
        if (w.status === 200 || w.status === 201) break;
        if (w.status === 409 || w.status === 422) continue; // another device saved in between: merge again
        if (w.status === 403 || w.status === 404) throw new Error("the token can read but not write: give it Contents read AND write");
        throw new Error("GitHub answered " + w.status + " when saving");
      }
      syncState.at = new Date();
    } catch (e) { syncState.err = e.message || String(e); }
    syncBusy = false; renderSyncBox();
    if (syncAgain) { syncAgain = false; syncSoon(); }
  }
  function renderSyncBox(busyMsg) {
    const el = $("syncBox"); if (!el) return;
    if (!sync) {
      el.innerHTML = `<b>See your bets on every device</b> <span class="dim">— keeps this log in a private GitHub repo of yours.</span>
        <div class="syncform"><input id="syncToken" type="password" placeholder="GitHub token (github_pat_…)" autocomplete="off" spellcheck="false">
        <input id="syncRepo" value="hardwood-bets" size="14" title="Name of your private repo"> <button id="syncGo" class="primary">Connect</button></div>
        <details><summary>How to set it up (once, about 3 minutes)</summary><ol>
          <li>On GitHub, create a new <b>private</b> repository named <code>hardwood-bets</code> (tick “Add a README”).</li>
          <li>Go to Settings → Developer settings → Personal access tokens → <b>Fine-grained tokens</b> → Generate new token.</li>
          <li>Repository access: <b>Only select repositories</b> → hardwood-bets. Permissions: <b>Contents → Read and write</b>. Set the longest expiration it allows.</li>
          <li>Copy the token, paste it above and press Connect. Do the same on your phone (the same token works on every device).</li>
        </ol><p class="dim">The token can only touch that one repo, and it's saved only in this browser. Don't connect on a computer other people use. To stop syncing on a device, press Disconnect; to cut off every device, delete the token on GitHub.</p></details>`;
      $("syncGo").onclick = connectSync;
      return;
    }
    const st = busyMsg || (syncState.err ? `<span class="edge-lo">Sync problem: ${syncState.err}</span>` : syncState.at ? `synced ${syncState.at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}` : "connected");
    el.innerHTML = `<b>Synced across your devices</b> <span class="dim">via ${sync.owner}/${sync.repo}</span> · ${st} <button id="syncNowBtn">Sync now</button> <button id="syncOff">Disconnect</button>`;
    $("syncNowBtn").onclick = syncNow;
    $("syncOff").onclick = () => { sync = null; try { localStorage.removeItem("hw_sync"); } catch (e) {} renderSyncBox(); toast("This device stopped syncing (your bets stay here and on GitHub)"); };
  }
  async function connectSync() {
    const token = $("syncToken").value.trim(), repo = ($("syncRepo").value.trim() || "hardwood-bets").replace(/^.*\//, "");
    if (!/^(github_pat_|ghp_)/.test(token)) { toast("That doesn't look like a GitHub token (they start with github_pat_)"); return; }
    $("syncGo").disabled = true; $("syncGo").textContent = "Checking…";
    try {
      const r = await fetch("https://api.github.com/user", { cache: "no-store", headers: { Authorization: "Bearer " + token, Accept: "application/vnd.github+json" } });
      if (r.status === 401) throw new Error("GitHub didn't accept that token");
      const me = await r.json();
      sync = { token, owner: me.login, repo };
      try { localStorage.setItem("hw_sync", JSON.stringify(sync)); } catch (e) {}
      await syncNow();
      if (syncState.err) toast("Connected, but: " + syncState.err); else toast(`Syncing with ${sync.owner}/${repo}: ${bets.length} bet${bets.length === 1 ? "" : "s"} in your log`);
    } catch (e) { toast(e.message); renderSyncBox(); }
  }
  if (sync) setTimeout(syncNow, 1500); // pull other devices' bets when the page opens
  document.addEventListener("visibilitychange", () => { if (!document.hidden && sync) syncNow(); });
  function editBet(id) {
    const b = bets.find((x) => x.id === id); if (!b) return;
    const f = $("betForm"), hasLine = (l) => l.line != null && !(l.type === "prop" && (l.stat === "dd" || l.stat === "td")) && l.type !== "ml";
    const res = (v) => `<option value="">auto</option>${["W", "L", "P", "V"].map((r) => `<option value="${r}" ${v === r ? "selected" : ""}>${{ W: "won", L: "lost", P: "push", V: "void" }[r]}</option>`).join("")}`;
    f.innerHTML = `<div class="card betform"><b>Edit bet</b>
      <label>Odds <input id="beOdds" value="${fmtAm(b.odds)}" size="8"></label>
      <label>Stake $ <input id="beStake" value="${b.stake}" size="6"></label>
      <label>Game date <input id="beDate" type="date" value="${b.date}"></label>
      <label title="Total the sportsbook paid back (stake included). Leave blank to use the odds.">Actual payout $ <input id="bePaid" value="${b.paid != null ? b.paid : ""}" size="8" placeholder="optional"></label>
      ${hasVoidLeg(b) ? `<div class="st">A leg in this parlay was voided. The sportsbook pays it at new, lower odds: type those odds above (your bet slip shows them), or enter what it paid back in Actual payout.</div>` : ""}
      <div class="belegs">${b.legs.map((x, i) => `<div class="beleg"><span>${legText(x.leg, x.key)} <span class="dim">${x.key.replace("@", " @ ")}</span></span>
        ${hasLine(x.leg) ? `<label>line <input data-line="${i}" type="number" step="0.5" value="${x.leg.line}"></label>` : ""}
        <label>result <select data-res="${i}">${res(x.manual)}</select></label>${b.legs.length > 1 ? ` <button class="x" data-rm="${i}" title="remove this leg">×</button>` : ""}</div>`).join("")}</div>
      <div class="dim">Leave results on "auto" to let the box scores decide. A leg set by you overrides the box score; the whole bet's result menu in the list still overrides everything.</div>
      <button id="beSave" class="primary">Save</button> <button id="beCancel">Cancel</button></div>`;
    f.style.display = "block";
    const removed = new Set();
    f.querySelectorAll("button[data-rm]").forEach((x) => (x.onclick = () => { removed.add(+x.dataset.rm); x.closest(".beleg").style.opacity = 0.35; x.disabled = true; }));
    $("beCancel").onclick = () => { f.style.display = "none"; };
    $("beSave").onclick = () => {
      const D = SGP.toDecimal($("beOdds").value), stake = parseFloat($("beStake").value), date = $("beDate").value;
      if (!D || !(stake > 0) || !/^\d{4}-\d\d-\d\d$/.test(date)) { toast("Check the odds (like -110 or +450), stake and date"); return; }
      const oddsChanged = b.odds !== (D >= 2 ? Math.round((D - 1) * 100) : Math.round(-100 / (D - 1)));
      b.stake = stake; b.date = date;
      const paid = $("bePaid").value.trim().replace(/[$,]/g, "");
      if (paid === "") delete b.paid; else if (isFinite(+paid) && +paid >= 0) b.paid = +paid; else { toast("Actual payout should be a dollar amount, like 37.50"); return; }
      b.odds = D >= 2 ? Math.round((D - 1) * 100) : Math.round(-100 / (D - 1));
      f.querySelectorAll("input[data-line]").forEach((inp) => { const v = parseFloat(inp.value); if (isFinite(v)) b.legs[+inp.dataset.line].leg.line = v; });
      f.querySelectorAll("select[data-res]").forEach((sel) => { const x = b.legs[+sel.dataset.res]; if (sel.value) x.manual = sel.value; else delete x.manual; });
      if (removed.size && removed.size < b.legs.length) b.legs = b.legs.filter((_, i) => !removed.has(i));
      if (hasVoidLeg(b) && (oddsChanged || b.paid != null)) b.repriced = true; // you've accounted for the re-pricing
      b.updated = Date.now();
      saveBets(); f.style.display = "none"; renderBets(); toast("Bet updated");
    };
  }
  function openBetForm(legs, am, modelP, date) {
    const f = $("betForm");
    f.innerHTML = `<div class="card betform"><b>Log this bet</b><div class="dim">${legs.map((x) => legText(x.leg, x.key)).join(" + ")}</div>
      <label>Odds you got <input id="bfOdds" value="${am != null ? fmtAm(Math.round(am)) : ""}" placeholder="-110 or +450" size="8"></label>
      <label>Stake $ <input id="bfStake" value="${localStorage.getItem("hw_stake") || "10"}" size="6"></label>
      <button id="bfSave" class="primary">Save to My bets</button> <button id="bfCancel">Cancel</button>
      ${modelP != null ? `<div class="dim">Model's chance right now: ${pct(modelP)} (fair ${american(modelP)})</div>` : ""}</div>`;
    f.style.display = "block";
    f.scrollIntoView({ block: "nearest" });
    $("bfCancel").onclick = () => { f.style.display = "none"; };
    $("bfSave").onclick = () => {
      const D = SGP.toDecimal($("bfOdds").value), stake = parseFloat($("bfStake").value);
      if (!D || !(stake > 0)) { toast("Enter the odds (like -110 or +450) and a stake"); return; }
      const amv = D >= 2 ? Math.round((D - 1) * 100) : Math.round(-100 / (D - 1));
      bets.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), at: new Date().toISOString(), updated: Date.now(), date, legs, odds: amv, stake, modelP });
      try { localStorage.setItem("hw_stake", String(stake)); } catch (e) {}
      saveBets(); f.style.display = "none";
      toast(`Saved to My bets: ${legs.length > 1 ? legs.length + "-leg parlay" : legText(legs[0].leg, legs[0].key)}`);
      if (activeTab() === "bets") renderBets();
    };
  }
  /* Grade one leg from final scores and box scores: "W", "L", "P" (push), "V" (void: player didn't play) or null. */
  /* Results straight from ESPN for bets the site's own data hasn't caught up on yet. The box-score data the site
     is rebuilt from usually lands a day late, so without this, last night's bets sat "open" until a rebuild. */
  const espnDay = {}, espnBoxes = {}; // date -> { at, games: { "A@H": {id, as, hs, h1a, h1h, final, period} } }; eventId -> { p, final }
  let gradeBusy = false, gradeTimer = null;
  function fetchEspnDay(date) {
    return fetch(ESPN + "scoreboard?dates=" + date.replace(/-/g, ""), { cache: "no-store" }).then((r) => r.json()).then((j) => {
      const games = {};
      for (const e of j.events || []) {
        const c = e.competitions[0], side = (h) => c.competitors.find((x) => x.homeAway === h) || {};
        const A = side("away"), H = side("home"), q = (t, i) => +(((t.linescores || [])[i] || {}).value || 0);
        games[`${A.team.abbreviation}@${H.team.abbreviation}`] = { id: e.id, as: +A.score || 0, hs: +H.score || 0, h1a: q(A, 0) + q(A, 1), h1h: q(H, 0) + q(H, 1),
          final: e.status.type.state === "post", period: e.status.period, half: e.status.type.name === "STATUS_HALFTIME" };
      }
      espnDay[date] = { at: Date.now(), games };
    }).catch(() => {});
  }
  async function refreshBetGrades() {
    if (gradeBusy || !model) return;
    gradeBusy = true;
    let changed = false;
    try {
      const open = bets.filter((b) => !b.manual && gradeBet(b) == null && b.date <= todayET());
      const dates = [...new Set(open.map((b) => b.date))];
      const stale = dates.filter((d) => !espnDay[d] || (Date.now() - espnDay[d].at > 90e3 && Object.values(espnDay[d].games).some((g) => !g.final)));
      if (stale.length) { await Promise.all(stale.map(fetchEspnDay)); changed = true; }
      const needBox = new Set();
      for (const b of open) for (const x of b.legs) {
        if (x.leg.type !== "prop") continue;
        const eg = espnDay[b.date] && espnDay[b.date].games[x.key];
        if (eg && eg.final && !(espnBoxes[eg.id] && espnBoxes[eg.id].final) && !(live.box[eg.id] && live.box[eg.id].final)) needBox.add(eg.id);
      }
      if (needBox.size) {
        await Promise.all([...needBox].map((id) => fetch(ESPN + "summary?event=" + id, { cache: "no-store" }).then((r) => r.json()).then((sm) => { espnBoxes[id] = { final: true, p: parseBox(sm) }; }).catch(() => {})));
        changed = true;
      }
    } finally { gradeBusy = false; }
    if (changed && activeTab() === "bets") renderBets(true);
    // keep checking while the bets tab is open and something is still being played or waiting on a result
    clearTimeout(gradeTimer);
    if (activeTab() === "bets" && bets.some((b) => !b.manual && gradeBet(b) == null && b.date <= todayET())) gradeTimer = setTimeout(refreshBetGrades, 120e3);
  }
  function gradeLeg(x, date) {
    const [A, H] = x.key.split("@"), l = x.leg;
    const eg = espnDay[date] && espnDay[date].games[x.key];
    let g = model.schedule.find((s) => s.date === date && s.away === A && s.home === H && s.home_score != null);
    let hs, as;
    if (g) { hs = g.home_score; as = g.away_score; }
    else if (eg && eg.final) { hs = eg.hs; as = eg.as; g = { id: eg.id, espn: true }; }
    else { const lg = live.day === date && live.games.find((y) => y.away === A && y.home === H && y.state === "post"); if (!lg) return null; hs = lg.hs; as = lg.as; g = lg; }
    const cmp = (v, line, over) => (v === line ? "P" : (v > line) === over ? "W" : "L");
    const m = hs - as, t = hs + as;
    legSeen.set(x, `final ${A} ${as}–${hs} ${H}`);
    if (l.type === "ml") return (l.side === "home" ? m : -m) > 0 ? "W" : "L";
    if (l.type === "spread") return cmp((l.side === "home" ? m : -m) + l.line, 0, true);
    if (l.type === "total") return cmp(t, l.line, l.side === "o");
    if (l.type === "ttotal") return cmp(l.team === "home" ? hs : as, l.line, l.side === "o");
    if (l.type === "h1total") return eg && (eg.final || eg.period > 2 || eg.half) ? cmp(eg.h1a + eg.h1h, l.line, l.side === "o") : null;
    // player prop
    let row = null;
    const lr = logs && logs.players && (logs.players[l.id] || []).find((r) => r[0] === date);
    if (lr) { if (lr[19]) return "V"; row = {}; for (const k in LOG_IX) row[k] = lr[LOG_IX[k]]; }
    else if (g.id && ((live.box[g.id] && live.box[g.id].final) || (espnBoxes[g.id] && espnBoxes[g.id].final))) {
      const bx = (live.box[g.id] && live.box[g.id].final ? live.box[g.id] : espnBoxes[g.id]).p, b = bx[l.id];
      if (!b || b.dnp) return "V"; row = b;
    }
    else if (g.espn) return null; // ESPN final score is in; box score still loading
    else if (logs && logs.players) {
      // the game is in the data but he has no line: he didn't play
      const teamPlayed = g.home_score != null && Object.values(logs.players).some((rs) => rs.some((r) => r[0] === date && (r[20] === A || r[20] === H)));
      return teamPlayed ? "V" : null;
    } else return null;
    const v = liveStat(row, l.stat);
    legSeen.set(x, l.stat === "dd" || l.stat === "td" ? (v ? "got it" : "didn't") : `had ${v}`);
    if (l.stat === "dd" || l.stat === "td") return (v === 1) === (l.side !== "u") ? "W" : "L";
    return cmp(v, l.line, l.side === "o");
  }
  const legSeen = new WeakMap(); // leg -> what the grader compared against ("had 24", "final 110-101")
  const legGrade = (x, date) => x.manual || gradeLeg(x, date);
  function gradeBet(b) {
    if (b.manual) return b.manual;
    const gs = b.legs.map((x) => legGrade(x, b.date));
    if (gs.includes("L")) return "L";
    if (gs.includes(null)) return null;
    const live_ = gs.filter((x) => x !== "P" && x !== "V");
    if (!live_.length) return gs.includes("V") && !gs.includes("P") ? "V" : "P";
    return "W";
  }
  // profit; when you've entered what the sportsbook actually paid back (e.g. a parlay re-priced after a void), use that
  const profitOf = (b, r) => (r === "L" ? -b.stake : b.paid != null && r ? b.paid - b.stake : r === "W" ? b.stake * (decOf(b.odds) - 1) : 0);
  const hasVoidLeg = (b) => b.legs.length > 1 && b.legs.some((x) => legGrade(x, b.date) === "V");
  const catOf = (b) => {
    if (b.legs.length > 1) return b.legs.length === 2 ? "Parlays: 2 legs" : "Parlays: 3+ legs";
    const l = b.legs[0].leg;
    if (l.type === "prop") return `Props: ${STAT_LBL[l.stat]}`;
    return { ml: "Moneyline", spread: "Spread", total: "Game total", ttotal: "Team total", h1total: "1st half total" }[l.type];
  };
  function renderBets(fromGrades) {
    if (activeTab() !== "bets") return;
    if (!fromGrades) refreshBetGrades();
    if ($("syncBox") && !$("syncBox").innerHTML) renderSyncBox();
    if (!logs) loadLogs().then(renderBets);
    const graded = bets.map((b) => ({ b, r: gradeBet(b) }));
    const done = graded.filter((x) => x.r && x.r !== "V");
    const W = done.filter((x) => x.r === "W").length, Lc = done.filter((x) => x.r === "L").length, Pc = done.filter((x) => x.r === "P").length;
    const staked = done.reduce((a, x) => a + x.b.stake, 0), prof = done.reduce((a, x) => a + profitOf(x.b, x.r), 0);
    const withP = done.filter((x) => x.b.modelP != null && x.r !== "P");
    const expHits = withP.reduce((a, x) => a + x.b.modelP, 0), hits = withP.filter((x) => x.r === "W").length;
    const money = (v) => `${v < 0 ? "−" : v > 0 ? "+" : ""}$${Math.abs(v).toFixed(2)}`;
    $("betCards").innerHTML = !bets.length ? "" : [
      ["Record", `${W}–${Lc}${Pc ? "–" + Pc : ""}`, `${graded.filter((x) => !x.r).length} still open`],
      ["Profit", `<span class="${prof >= 0 ? "edge-hi" : "edge-lo"}">${money(prof)}</span>`, `on $${staked.toFixed(2)} staked`],
      ["Return on money bet", staked ? `<span class="${prof >= 0 ? "edge-hi" : "edge-lo"}">${((prof / staked) * 100).toFixed(1)}%</span>` : "–", "profit ÷ total staked"],
      ["Model's call", withP.length ? `${hits} won / ${expHits.toFixed(1)} expected` : "–", withP.length ? "wins vs. what the model's chances added up to" : "log bets from the site to track this"],
    ].map(([k, v, s]) => `<div class="card"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${s}</div></div>`).join("");
    // breakdown
    const groups = {};
    const addG = (name, x) => { const g = (groups[name] = groups[name] || { n: 0, w: 0, l: 0, st: 0, pr: 0 }); g.n++; if (x.r === "W") g.w++; if (x.r === "L") g.l++; g.st += x.b.stake; g.pr += profitOf(x.b, x.r); };
    for (const x of done) {
      addG(catOf(x.b), x);
      if (x.b.legs.length === 1 && x.b.legs[0].leg.side && /^[ou]$/.test(x.b.legs[0].leg.side)) addG(x.b.legs[0].leg.side === "o" ? "All overs" : "All unders", x);
    }
    const gk = Object.keys(groups).sort((a, b) => groups[b].n - groups[a].n);
    $("betBreak").innerHTML = gk.length ? `<h3 class="sec">By type</h3><div class="ltable"><table><tr><th>Type</th><th>Record</th><th>Staked</th><th>Profit</th><th>Return</th></tr>` + gk.map((k) => { const g = groups[k]; return `<tr><td>${k}</td><td>${g.w}–${g.l}${g.n - g.w - g.l ? "–" + (g.n - g.w - g.l) : ""}</td><td>$${g.st.toFixed(2)}</td><td class="${g.pr >= 0 ? "edge-hi" : "edge-lo"}">${money(g.pr)}</td><td>${((g.pr / g.st) * 100).toFixed(1)}%</td></tr>`; }).join("") + `</table></div>` : "";
    const lbl = { W: `<span class="lchip win">WON</span>`, L: `<span class="lchip lose">LOST</span>`, P: `<span class="lchip">PUSH</span>`, V: `<span class="lchip">VOID</span>` };
    $("betList").innerHTML = !bets.length ? `<p class="dim">No bets logged yet. Use “Log bet” on the Edges tab, or “Log this bet” under your parlay slip, after you place a bet. Results grade themselves from the box scores.</p>` :
      `<h3 class="sec">Your bets</h3><div class="ltable"><table><tr><th>Date</th><th>Bet</th><th>Odds</th><th>Stake</th><th class="adv">Model</th><th>Result</th><th>Profit</th><th></th></tr>` + graded.map(({ b, r }) => `<tr><td>${fmtDay(b.date)}</td>
        <td>${b.legs.map((x) => { const g = legGrade(x, b.date), seen = g === "V" && x.leg.type === "prop" ? "didn't play" : legSeen.get(x); return `${legText(x.leg, x.key)} <span class="dim">${x.key.replace("@", " @ ")}</span>${b.legs.length > 1 && g ? ` ${lbl[g]}` : ""}${seen && !x.manual ? ` <span class="dim">(${seen})</span>` : ""}${x.manual ? ` <span class="dim">(set by you)</span>` : ""}`; }).join("<br>")}</td>
        <td>${fmtAm(b.odds)}</td><td>$${b.stake}</td><td class="adv">${b.modelP != null ? pct(b.modelP) : "–"}</td>
        <td>${r ? lbl[r] : `<span class="dim">open</span>`}${b.manual ? ` <span class="dim">(set by you)</span>` : ""}${hasVoidLeg(b) && r !== "L" && b.paid == null && !b.repriced ? `<div class="st">⚠ a leg was voided, so the sportsbook re-priced this parlay: use Edit to enter the new odds or what it paid</div>` : ""}</td><td>${r ? money(profitOf(b, r)) : ""}${b.paid != null && r && r !== "L" ? `<div class="dim">paid $${b.paid.toFixed(2)}</div>` : ""}</td>
        <td class="acts"><select data-set="${b.id}" title="Set the result yourself"><option value="">auto</option>${["W", "L", "P", "V"].map((v) => `<option value="${v}" ${b.manual === v ? "selected" : ""}>${{ W: "won", L: "lost", P: "push", V: "void" }[v]}</option>`).join("")}</select> <button data-edit="${b.id}" title="Edit odds, stake, date, lines or a leg's result">Edit</button> <button class="x" data-del="${b.id}" title="delete">×</button></td></tr>`).join("") + `</table></div>`;
    $("betList").querySelectorAll("select[data-set]").forEach((s) => (s.onchange = () => { const b = bets.find((x) => x.id === s.dataset.set); b.manual = s.value || undefined; b.updated = Date.now(); saveBets(); renderBets(); }));
    $("betList").querySelectorAll("button[data-edit]").forEach((x) => (x.onclick = () => editBet(x.dataset.edit)));
    $("betList").querySelectorAll("button[data-del]").forEach((x) => (x.onclick = () => { if (!confirmDel(x)) return; betsDeleted[x.dataset.del] = Date.now(); bets = bets.filter((b) => b.id !== x.dataset.del); saveBets(); renderBets(); }));
  }
  function confirmDel(btn) { // two clicks to delete, no pop-up
    if (btn.dataset.armed) return true;
    btn.dataset.armed = "1"; btn.textContent = "delete?"; setTimeout(() => { delete btn.dataset.armed; btn.textContent = "×"; }, 2500);
    return false;
  }
  function initBets() {
    $("btnBetExport").onclick = () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([JSON.stringify(bets, null, 1)], { type: "application/json" }));
      a.download = `hardwood-bets-${todayET()}.json`; a.click();
    };
    $("betImport").onchange = (e) => {
      const f = e.target.files[0]; if (!f) return;
      f.text().then((t) => { const arr = JSON.parse(t); const have = new Set(bets.map((b) => b.id)); let n = 0; for (const b of arr) if (b && b.id && b.legs && !have.has(b.id)) { bets.push(b); n++; } bets.sort((a, b) => (a.at < b.at ? 1 : -1)); saveBets(); renderBets(); toast(`Imported ${n} bet${n === 1 ? "" : "s"}`); }).catch(() => toast("That file isn't a bet log export"));
      e.target.value = "";
    };
    $("btnSlipLog").onclick = () => {
      const keys = Object.keys(sgpByGame).filter((k) => sgpByGame[k].length);
      if (!keys.length) { toast("Your slip is empty"); return; }
      const legs = []; for (const k of keys) for (const l of sgpByGame[k]) legs.push({ key: k, leg: JSON.parse(JSON.stringify(l)) });
      let P = 1; for (const k of keys) { const r = resultFor(k); if (!r) { P = null; break; } P *= SGP.evaluate(sgpByGame[k], r).joint; }
      const D = SGP.toDecimal($("slipBook").value), am = D ? (D >= 2 ? (D - 1) * 100 : -100 / (D - 1)) : null;
      const dates = keys.map((k) => { const [a, h] = k.split("@"); const g = model.schedule.find((s) => s.away === a && s.home === h && s.date >= todayET()) || model.schedule.filter((s) => s.away === a && s.home === h).pop(); return g ? g.date : $("dateSel").value; });
      openBetForm(legs, am, P, dates.sort()[0]);
    };
    $("edgeKind").onchange = $("edgeMin").onchange = renderEdges;
  }

  // ---------------- season outlook ----------------
  let seasonData = null, seasonSort = "proj_w";
  function renderSeason() {
    if (activeTab() !== "season") return;
    if (!seasonData) {
      $("seasonBody").innerHTML = `<p class="dim">Loading…</p>`;
      fetch("data/season.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : Promise.reject())).then((j) => { seasonData = j; renderSeason(); })
        .catch(() => { $("seasonBody").innerHTML = `<p class="dim">The season outlook hasn't been built yet. It appears after the next data update.</p>`; });
      return;
    }
    const S = seasonData, P = (x) => (x >= 0.995 ? ">99%" : x > 0 && x < 0.005 ? "<1%" : Math.round(x * 100) + "%");
    $("seasonInfo").textContent = `${S.seasons.toLocaleString()} simulated seasons · ${S.games_left} games left · updated ${new Date(S.generated).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
    const games = 82;
    const cols = [
      ["Record", (t) => `${t.w}-${t.l}`, null],
      ["Projected", (t) => `<b>${Math.round(t.proj_w)}-${games - Math.round(t.proj_w)}</b>`, "proj_w"],
      ["Likely range", (t) => `<span class="dim">${t.w10}–${t.w90} wins</span>`, null, "adv"],
      ["Strength", (t) => `${t.rating >= 0 ? "+" : ""}${t.rating.toFixed(1)}${Math.abs(t.rating_now - t.rating) >= 1 ? ` <span class="dim" title="with tonight's injury report">(now ${t.rating_now >= 0 ? "+" : ""}${t.rating_now.toFixed(1)})</span>` : ""}`, "rating", "adv"],
      ["Playoffs", (t) => `<span class="sbar" style="width:${Math.round(t.playoff * 60)}px"></span>${P(t.playoff)}`, "playoff"],
      ["Top 6 (no play-in)", (t) => P(t.top6), "top6", "adv"],
      ["Play-in", (t) => P(t.playin), "playin", "adv"],
      ["#1 seed", (t) => P(t.seed[0]), null, "adv"],
      ["2nd round", (t) => P(t.r2), "r2", "adv"],
      ["Conf. finals", (t) => P(t.cf), "cf"],
      ["Finals", (t) => P(t.finals), "finals"],
      ["Title", (t) => `<b>${P(t.title)}</b>`, "title"],
    ];
    const conf = (c) => {
      const ts = Object.entries(S.teams).filter(([, t]) => t.conf === c).sort((a, b) => b[1][seasonSort] - a[1][seasonSort] || b[1].proj_w - a[1].proj_w);
      return `<h3 class="sec">${c}</h3><div class="ltable season"><table><tr><th>#</th><th>Team</th>${cols.map(([h, , k, cl]) => `<th class="${cl || ""} ${k ? "sortable" : ""}" ${k ? `data-sort="${k}"` : ""}>${h}${k === seasonSort ? " ▾" : ""}</th>`).join("")}</tr>` +
        ts.map(([abbr, t], i) => `<tr class="${i === 5 || i === 9 ? "cutline" : ""}"><td class="dim">${i + 1}</td><td><b style="color:${col(abbr)}">${abbr}</b> <span class="dim">${model.teams[abbr] ? model.teams[abbr].name.replace(/^.* /, "") : ""}</span></td>${cols.map(([, f, , cl]) => `<td class="${cl || ""}">${f(t)}</td>`).join("")}</tr>`).join("") + `</table></div>`;
    };
    const seedGrid = (c) => {
      const ts = Object.entries(S.teams).filter(([, t]) => t.conf === c).sort((a, b) => b[1].proj_w - a[1].proj_w);
      return `<div class="ltable"><table class="seedgrid"><tr><th>${c}</th>${Array.from({ length: 15 }, (_, i) => `<th>${i + 1}</th>`).join("")}</tr>` + ts.map(([abbr, t]) => `<tr><td style="text-align:left"><b style="color:${col(abbr)}">${abbr}</b></td>${t.seed.map((p) => `<td style="background:rgba(255,138,61,${Math.min(0.85, p * 1.6).toFixed(2)})">${p >= 0.01 ? Math.round(p * 100) : ""}</td>`).join("")}</tr>`).join("") + `</table></div>`;
    };
    $("seasonBody").innerHTML = conf("East") + conf("West") +
      `<details class="adv"><summary>Seeding chances (% of simulations finishing in each spot)</summary>${seedGrid("East")}${seedGrid("West")}</details>` +
      `<p class="note">Lines under 6th and 10th mark the playoff and play-in cutoffs (sorted by projected wins). How it works: every pair of teams plays ${"many"} neutral-court games in the full simulator to rate each team (Strength = points better than an average team on a neutral floor, using this season blended with last season). Each remaining game is then played out from those ratings plus home court, with tonight's injury report used for the next ${S.inj_days} days and full rosters after that. Each simulated season also lets every team get better or worse by a random amount (trades, injuries, slumps), so far-off odds stay honest. Then the play-in and playoffs are played out (best of seven, home court to the higher seed).</p>`;
    $("seasonBody").querySelectorAll("th[data-sort]").forEach((th) => (th.onclick = () => { seasonSort = th.dataset.sort; renderSeason(); }));
  }

  // ---------------- live ----------------
  const ESPN = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/";
  const LIVE_SD = 1; // the sim's spread of final margins now matches real games
  const live = { day: null, games: [], box: {}, hist: {}, open: {}, timer: null, at: null, err: null, busy: false };
  const BOX_COL = { MIN: "min", PTS: "pts", REB: "reb", AST: "ast", STL: "stl", BLK: "blk", TO: "tov", PF: "pf" };
  function liveLeft(g) { // seconds left in the game (regulation, or this overtime)
    if (g.state === "pre") return 2880;
    if (g.state === "post") return 0;
    const c = String(g.clock || "0"), sec = c.includes(":") ? +c.split(":")[0] * 60 + +c.split(":")[1] : +c;
    return g.period <= 4 ? (4 - g.period) * 720 + sec : sec;
  }
  function liveFetch() {
    if (live.busy) return Promise.resolve();
    live.busy = true;
    return fetch(ESPN + "scoreboard", { cache: "no-store" }).then((r) => r.json()).then((j) => {
      live.err = null;
      live.day = j.day && j.day.date ? j.day.date : todayET();
      live.games = (j.events || []).map((e) => {
        const c = e.competitions[0], tm = (s) => c.competitors.find((x) => x.homeAway === s) || {};
        const A = tm("away"), H = tm("home");
        return { id: e.id, away: A.team && A.team.abbreviation, home: H.team && H.team.abbreviation, as: +A.score || 0, hs: +H.score || 0,
          state: e.status.type.state, period: e.status.period, clock: e.status.displayClock, detail: e.status.type.shortDetail, start: e.date,
          half: e.status.type.name === "STATUS_HALFTIME" };
      });
      live.at = new Date();
      // box scores: the games you opened, plus any in-progress or finished game you're tracking a player in
      const want = live.games.filter((g) => g.state !== "pre" && (live.open[g.id] || liveTracked(g)));
      return Promise.all(want.map((g) => g.state === "post" && live.box[g.id] && live.box[g.id].final ? null : fetch(ESPN + "summary?event=" + g.id, { cache: "no-store" }).then((r) => r.json()).then((s) => {
        live.box[g.id] = { at: Date.now(), final: g.state === "post", p: parseBox(s) };
      }).catch(() => {})));
    }).catch((e) => { live.err = "Couldn't reach the live scoreboard (" + e.message + "). Retrying…"; })
      .finally(() => { live.busy = false; renderLive(); });
  }
  function parseBox(s) { // ESPN game summary -> { athleteId: { min, pts, reb, ast, fg3m, stl, blk, tov, pf, dnp, team } }
    const out = {};
    for (const side of (s.boxscore && s.boxscore.players) || []) {
      const st = side.statistics && side.statistics[0];
      if (!st) continue;
      for (const a of st.athletes || []) {
        const row = { dnp: a.didNotPlay, team: side.team && side.team.abbreviation, starter: a.starter };
        (st.names || st.labels || []).forEach((nm, i) => {
          const v = (a.stats || [])[i];
          if (BOX_COL[nm]) row[BOX_COL[nm]] = +v || 0;
          if (nm === "3PT") row.fg3m = +String(v || "0").split("-")[0] || 0;
        });
        out[a.athlete.id] = row;
      }
    }
    return out;
  }
  function startLive() {
    stopLive();
    const tick = () => {
      liveFetch().then(() => {
        const anyLive = live.games.some((g) => g.state === "in"), soon = live.games.some((g) => g.state === "pre" && new Date(g.start) - Date.now() < 20 * 60000);
        live.timer = setTimeout(tick, anyLive || soon ? 20000 : 120000);
      });
      if (live.day && model && (!slate || slate.date !== live.day) && model.schedule.some((g) => g.date === live.day) && $("dateSel").value !== live.day) {
        $("dateSel").value = live.day; renderGames(); slateStale = true;
      }
      if (model && (!slate || slateStale || slate.date !== $("dateSel").value)) runSlate();
    };
    tick();
  }
  function stopLive() { clearTimeout(live.timer); live.timer = null; }
  document.addEventListener("visibilitychange", () => { if (activeTab() === "live") (document.hidden ? stopLive() : startLive()); });

  const liveKey = (g) => `${g.away}@${g.home}`;
  function liveRes(g) {
    if (!slate || slate.date !== live.day) return null;
    const x = slate.games.find((y) => y.g.away === g.away && y.g.home === g.home);
    if (!x) return null;
    if (!x._lv) {
      const r = x.res, m = Array.from(r.home, (h, i) => h - r.away[i]), t = Array.from(r.home, (h, i) => h + r.away[i]);
      const sd = (a, mu) => Math.sqrt(meanOf(a.map((v) => (v - mu) ** 2)));
      const muM = meanOf(m), muT = meanOf(t), h1 = Array.from(r.home1h, (h, i) => h + r.away1h[i]), muH1 = meanOf(h1);
      const muH = meanOf(Array.from(r.home)), muA = meanOf(Array.from(r.away));
      x._lv = { muM, sdM: sd(m, muM), muT, sdT: sd(t, muT), muH, sdH: sd(Array.from(r.home), muH), muA, sdA: sd(Array.from(r.away), muA), muH1, sdH1: sd(h1, muH1), res: r };
    }
    return x._lv;
  }
  const Phi = (z) => normCdf(z);
  // probability a quantity finishes above `line`, given what's in already and a normal guess for the rest
  function pFinishOver(cur, remMu, remSd, line) {
    if (remSd <= 1e-6) return cur + remMu > line ? 1 : 0;
    return 1 - Phi((line - cur - remMu) / remSd);
  }
  function liveWin(g, P) { // home team's chance to win
    const m = g.hs - g.as, f = liveLeft(g) / 2880;
    if (g.state === "post") return m > 0 ? 1 : 0;
    if (!P) return null;
    if (f <= 0) return m > 0 ? 1 : m < 0 ? 0 : 0.5;
    return Phi((m + P.muM * f) / (P.sdM * LIVE_SD * Math.sqrt(f)));
  }
  function liveStat(row, stat) {
    if (!row) return null;
    const v = (k) => row[k] || 0;
    if (stat === "pra") return v("pts") + v("reb") + v("ast");
    if (stat === "pr") return v("pts") + v("reb");
    if (stat === "pa") return v("pts") + v("ast");
    if (stat === "ra") return v("reb") + v("ast");
    if (stat === "stocks") return v("stl") + v("blk");
    if (stat === "dd" || stat === "td") { const c = ["pts", "reb", "ast", "stl", "blk"].filter((k) => v(k) >= 10).length; return c >= (stat === "dd" ? 2 : 3) ? 1 : 0; }
    return v(stat);
  }
  /* Where a player is heading: what's in, the minutes he likely has left, and the chance he clears a line. */
  function livePlayer(g, P, id, stat, line) {
    const bx = live.box[g.id], row = bx && bx.p[id];
    const pr = P && P.res.players[id];
    const cur = row ? liveStat(row, stat) : g.state === "pre" ? 0 : null;
    if (cur == null) return { cur: null };
    const f = liveLeft(g) / 2880, done = g.state === "post" || (row && (row.pf >= 6 || (row.dnp && g.state !== "pre")));
    if (!pr || stat === "dd" || stat === "td") {
      return { cur, done, p: done ? (line != null ? (cur > line ? 1 : 0) : null) : null, pace: null };
    }
    const projMin = meanOf(pr.d.min), projV = meanOf(pr.d[stat]), sdV = Math.sqrt(meanOf(Array.from(pr.d[stat], (x) => (x - projV) ** 2)));
    const curMin = row ? row.min || 0 : 0;
    let rm = done ? 0 : 0.5 * projMin * f + 0.5 * Math.max(0, projMin - curMin); // half "his share of the time left", half "his usual minutes minus what he's played"
    rm = Math.max(0, Math.min(rm, 48 * f + (g.period > 4 ? 5 * f : 0)));
    const rate = projMin > 0 ? projV / projMin : 0, share = projMin > 0 ? Math.min(1, rm / projMin) : 0;
    const remMu = rate * rm, remSd = sdV * Math.sqrt(share);
    const p = line == null ? null : done ? (cur > line ? 1 : 0) : pFinishOver(cur, remMu, Math.max(remSd, share > 0 ? 0.35 : 0), Math.floor(line) + 0.5 - (Number.isInteger(line) ? 0.5 : 0));
    return { cur, done, p, pace: cur + remMu, proj: projV, min: curMin };
  }
  /* Live chance that a parlay leg wins. */
  function liveLeg(l, g, P) {
    const f = liveLeft(g) / 2880, fin = g.state === "post", m = g.hs - g.as, t = g.hs + g.as;
    const side = (b) => (l.side === "u" ? 1 - b : b);
    if (l.type === "prop") {
      const lp = livePlayer(g, P, l.id, l.stat, l.stat === "dd" || l.stat === "td" ? 0.5 : l.line);
      if (lp.cur == null) return { p: null, now: "–" };
      const now = l.stat === "dd" || l.stat === "td" ? (lp.cur ? "yes" : "not yet") : `${lp.cur}` + (lp.pace != null && !lp.done ? ` · on pace ${lp.pace.toFixed(1)}` : "");
      return { p: lp.p == null ? null : side(lp.p), now, done: lp.done };
    }
    if (fin) {
      let w;
      if (l.type === "ml") w = (l.side === "home" ? m : -m) > 0;
      else if (l.type === "spread") w = (l.side === "home" ? m : -m) + l.line > 0;
      else if (l.type === "total") w = l.side === "o" ? t > l.line : t < l.line;
      else if (l.type === "ttotal") { const s = l.team === "home" ? g.hs : g.as; w = l.side === "o" ? s > l.line : s < l.line; }
      else if (l.type === "h1total") w = null;
      return { p: w == null ? null : w ? 1 : 0, now: `final ${g.as}-${g.hs}`, done: true };
    }
    if (!P) return { p: null, now: g.state === "pre" ? "not started" : `${g.as}-${g.hs}` };
    const now = g.state === "pre" ? "not started" : `${g.away} ${g.as}-${g.hs} ${g.home}`, rf = Math.sqrt(Math.max(f, 1e-6)) * LIVE_SD;
    let p = null;
    if (l.type === "ml") { const ph = liveWin(g, P); p = l.side === "home" ? ph : 1 - ph; }
    else if (l.type === "spread") { const mm = l.side === "home" ? m + P.muM * f : -(m + P.muM * f); p = Phi((mm + l.line) / (P.sdM * rf)); }
    else if (l.type === "total") p = side(pFinishOver(t, P.muT * f, P.sdT * rf, l.line));
    else if (l.type === "ttotal") { const home = l.team === "home"; p = side(pFinishOver(home ? g.hs : g.as, (home ? P.muH : P.muA) * f, (home ? P.sdH : P.sdA) * rf, l.line)); }
    else if (l.type === "h1total") {
      if (g.period > 2 || (g.half)) return { p: null, now: `half done: ${t} pts`, done: true, settled: side(t > l.line ? 1 : 0) };
      const f1 = Math.max(0, liveLeft(g) - 1440) / 1440;
      p = side(pFinishOver(t, P.muH1 * f1, P.sdH1 * Math.sqrt(f1) * LIVE_SD, l.line));
    }
    return { p, now };
  }
  function liveTracked(g) {
    const k = liveKey(g);
    if ((sgpByGame[k] || []).length) return true;
    for (const id of favs) if (players[id] && (players[id].team === g.away || players[id].team === g.home)) return true;
    return !!(slate && slate.date === live.day && todayPlaysLive().some((pl) => liveKey(pl.x.g) === k));
  }
  const chip = (p, done) => {
    if (p == null) return `<span class="lchip">–</span>`;
    if (done) return p >= 0.5 ? `<span class="lchip win">✓ HIT</span>` : `<span class="lchip lose">✗ MISSED</span>`;
    if (p >= 0.995) return `<span class="lchip win">✓ HIT</span>`;
    if (p <= 0.005) return `<span class="lchip lose">✗ DEAD</span>`;
    return `<span class="lchip ${p >= 0.6 ? "good" : p <= 0.4 ? "bad" : ""}">${Math.round(p * 100)}%</span>`;
  };
  const clockText = (g) => g.state === "pre" ? tipTime(g.start) : g.state === "post" ? (g.period > 4 ? `Final/${g.period > 5 ? g.period - 4 : ""}OT` : "Final") : g.half ? "Halftime" : `${g.period > 4 ? (g.period > 5 ? g.period - 4 : "") + "OT" : "Q" + g.period} ${g.clock}`;

  function renderLive() {
    if (activeTab() !== "live" || !model) return;
    const gs = live.games;
    $("liveInfo").innerHTML = live.err ? `<span class="bad">${live.err}</span>` : live.at ? `updated ${live.at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" })} · refreshes on its own every 20 s while games are on` : "loading scoreboard…";
    if (!gs.length) { $("liveGames").innerHTML = live.at ? `<p class="dim">No NBA games today.</p>` : ""; $("liveBets").innerHTML = $("livePlays").innerHTML = $("liveFavs").innerHTML = ""; return; }
    const byKey = {}; for (const g of gs) byKey[liveKey(g)] = g;
    const waiting = !slate || slate.date !== live.day || !slate.games.length;
    const simming = !slate || slate.date !== live.day || !slate.done;
    // ---- your bets ----
    const keys = Object.keys(sgpByGame).filter((k) => sgpByGame[k].length && byKey[k]);
    let bets = "";
    if (keys.length) {
      let all = 1, known = true, dead = false, nL = 0;
      bets = keys.map((k) => {
        const g = byKey[k], P = liveRes(g);
        return `<div class="slipgame"><div class="gh"><span>${g.away} @ ${g.home}</span><span class="dim">${clockText(g)}</span></div>` + sgpByGame[k].map((l) => {
          const r = liveLeg(l, g, P), p = r.settled != null ? r.settled : r.p; nL++;
          if (p == null) known = false; else { all *= p; if (p <= 0.005) dead = true; }
          return `<div class="leg"><span>${legText(l, k)}</span><span class="dim">${r.now}</span>${chip(p, r.done || r.settled != null)}</div>`;
        }).join("") + "</div>";
      }).join("");
      const head = dead ? `<b class="bad">Parlay is dead</b> — a leg already lost.` : known ? `All ${nL} legs hitting right now: <b>${Math.round(all * 100)}%</b> <span class="dim">(legs treated as independent once games are under way)</span>` : `<span class="dim">Live chances show once each game has started and been simulated.</span>`;
      bets = `<h3 class="sec">Your parlay slip <span class="dim">live</span></h3><div class="card lslip"><div class="lhead">${head}</div>${bets}</div>`;
    } else if (Object.values(sgpByGame).some((l) => l.length)) bets = `<h3 class="sec">Your parlay slip</h3><p class="dim">None of the games on your slip are on today's scoreboard.</p>`;
    $("liveBets").innerHTML = bets;
    // ---- the model's plays and your favorites, live ----
    let plays = "";
    if (!waiting) {
      const list = todayPlaysLive();
      if (list.length) plays = `<h3 class="sec">Model's favorite plays <span class="dim">how they're doing</span></h3><div class="ltable"><table><tr><th>Player</th><th>Play</th><th>Now</th><th>On pace</th><th>Chance</th></tr>` + list.map((pl) => {
        const g = byKey[liveKey(pl.x.g)]; if (!g) return "";
        const lp = livePlayer(g, liveRes(g), pl.p.id, pl.k, pl.line), p = lp.p == null ? null : pl.side === "u" ? 1 - lp.p : lp.p;
        return `<tr><td><span class="pl" data-pid="${pl.p.id}" data-stat="${pl.k}" data-key="${liveKey(g)}">${pl.p.name}</span> <span class="dim">${pl.p.team} · ${clockText(g)}</span></td><td>${pl.side === "o" ? "Over" : "Under"} ${pl.line} ${STAT_LBL[pl.k]}</td><td>${lp.cur == null ? "–" : lp.cur}${lp.min ? ` <span class="dim">in ${lp.min} min</span>` : ""}</td><td>${lp.pace != null && !lp.done && g.state !== "pre" ? lp.pace.toFixed(1) : "–"}</td><td>${g.state === "pre" ? `<span class="dim">pre-game ${Math.round(pl.pr * 100)}%</span>` : chip(p, lp.done)}</td></tr>`;
      }).join("") + "</table></div>";
    }
    $("livePlays").innerHTML = plays;
    const fl = [...favs].filter((id) => players[id] && gs.some((g) => g.away === players[id].team || g.home === players[id].team));
    $("liveFavs").innerHTML = fl.length ? `<h3 class="sec">Your favorites</h3><div class="ltable"><table><tr><th>Player</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>3PM</th><th>PRA</th></tr>` + fl.map((id) => {
      const g = gs.find((x) => x.away === players[id].team || x.home === players[id].team), P = liveRes(g), bx = live.box[g.id], row = bx && bx.p[id];
      const cell = (k) => { const lp = livePlayer(g, P, id, k, null), pj = P && P.res.players[id] ? meanOf(P.res.players[id].d[k]) : null; return `<td>${row ? liveStat(row, k) : "–"}${pj != null ? ` <span class="dim">/ ${pj.toFixed(1)}</span>` : ""}</td>`; };
      return `<tr><td><span class="pl" data-pid="${id}" data-key="${liveKey(g)}">${players[id].name}</span> <span class="dim">${clockText(g)}</span></td><td>${row ? row.min : "–"}</td>${["pts", "reb", "ast", "fg3m", "pra"].map(cell).join("")}</tr>`;
    }).join("") + `</table></div><p class="note">Now / model's projection for the whole game.</p>` : "";
    // ---- games ----
    const ord = { in: 0, pre: 1, post: 2 };
    const shown = gs.slice().sort((a, b) => ord[a.state] - ord[b.state] || new Date(a.start) - new Date(b.start));
    $("liveGames").innerHTML = (simming && gs.some((g) => g.state !== "post") ? `<p class="dim">Simulating today's games for the live win chances… (${$("todayProg").style.width || "0%"})</p>` : "") + shown.map((g) => {
      const P = liveRes(g), ph = liveWin(g, P), A = g.away, H = g.home;
      if (ph != null && g.state === "in") { const h = live.hist[g.id] || (live.hist[g.id] = []), el = 2880 - liveLeft(g) + (g.period > 4 ? (g.period - 4) * 300 : 0); if (!h.length || h[h.length - 1][0] !== el) h.push([el, ph]); }
      const pre = P ? `Model before tip: ${P.muM >= 0 ? H : A} by ${Math.abs(P.muM).toFixed(1)}, total ${P.muT.toFixed(0)}` : g.state === "post" ? "" : `<span class="dim">${simming ? "simulating this game…" : "no simulation for this game"}</span>`;
      const lead = ph == null ? "" : ph >= 0.5 ? [H, ph] : [A, 1 - ph];
      const wpTxt = ph == null ? "" : g.state === "post" ? `<b style="color:${col(lead[0])}">${lead[0]}</b> won` : `<b style="color:${col(lead[0])}">${lead[0]}</b> ${Math.round(lead[1] * 100) >= 100 ? ">99" : Math.round(lead[1] * 100)}% to win`;
      const bar = ph == null ? "" : `<div class="bar"><i style="width:${((1 - ph) * 100).toFixed(1)}%;background:${col(A)}"></i><i style="width:${(ph * 100).toFixed(1)}%;background:${col(H)}"></i></div>`;
      const pace = P && g.state === "in" && liveLeft(g) < 2880 ? ` · total on pace ${(g.as + g.hs + P.muT * liveLeft(g) / 2880).toFixed(0)}` : "";
      return `<div class="gcard lgame ${g.state} ${live.open[g.id] ? "wide" : ""}"><div class="top"><span class="teams"><span style="color:${col(A)}">${A}</span> ${g.state === "pre" ? "" : `<b>${g.as}</b>`} <span class="dim">@</span> ${g.state === "pre" ? "" : `<b>${g.hs}</b>`} <span style="color:${col(H)}">${H}</span></span><span class="when ${g.state === "in" ? "onair" : ""}">${g.state === "in" ? "● " : ""}${clockText(g)}</span></div>
        <div class="verdict">${wpTxt}${pace}</div>${bar}${sparkWP(g, P)}<div class="out">${pre}</div>
        ${g.state === "pre" ? "" : `<div class="acts"><button data-lbox="${g.id}">${live.open[g.id] ? "Hide box score" : "Box score vs. projections"}</button></div>`}
        ${live.open[g.id] ? liveBoxHtml(g, P) : ""}</div>`;
    }).join("");
    $("liveGames").querySelectorAll("button[data-lbox]").forEach((b) => (b.onclick = () => {
      const id = b.dataset.lbox; live.open[id] = !live.open[id];
      if (live.open[id] && !live.box[id]) { b.textContent = "Loading…"; live.busy = false; liveFetch(); } else renderLive();
    }));
    document.querySelectorAll("#tab-live .pl[data-pid]").forEach((s) => (s.onclick = () => openPlayer(s.dataset.pid, s.dataset.stat || "pts", s.dataset.key)));
  }
  function todayPlaysLive() { // the Today page's picks, computed as before tip-off (works once the games have started too)
    try { return todayPlays(); } catch (e) { return []; }
  }
  function sparkWP(g, P) {
    const h = live.hist[g.id];
    if (!P || !h || !h.length) return "";
    const W = 300, Hh = 34, len = Math.max(2880, h[h.length - 1][0]), X = (e) => (e / len) * W, Y = (p) => 2 + (1 - p) * (Hh - 4);
    const p0 = Phi(P.muM / P.sdM);
    let pts = `0,${Y(p0).toFixed(1)}`; for (const [e, p] of h) pts += ` ${X(e).toFixed(1)},${Y(p).toFixed(1)}`;
    return `<svg class="lspark" viewBox="0 0 ${W} ${Hh}" preserveAspectRatio="none"><line x1="0" x2="${W}" y1="${Y(0.5)}" y2="${Y(0.5)}" stroke="#2a3a4c"/>${[720, 1440, 2160].map((q) => `<line x1="${X(q)}" x2="${X(q)}" y1="0" y2="${Hh}" stroke="#16212d"/>`).join("")}<polyline points="${pts}" fill="none" stroke="#e8eef5" stroke-width="1.4" vector-effect="non-scaling-stroke"/></svg><div class="lsparkl dim"><span>${g.away} on top</span><span>since you opened this page</span><span>${g.home} below</span></div>`;
  }
  function liveBoxHtml(g, P) {
    const bx = live.box[g.id];
    if (!bx) return `<p class="dim">Loading box score…</p>`;
    return `<div class="lboxes">` + [g.away, g.home].map((t) => {
      const ids = Object.keys(bx.p).filter((id) => bx.p[id].team === t);
      const extra = P ? Object.keys(P.res.players).filter((id) => P.res.players[id].team === t && !bx.p[id]) : [];
      const rows = ids.concat(extra).map((id) => {
        const row = bx.p[id], pr = P && P.res.players[id];
        const nm = (players[id] && players[id].name) || (pr && pr.name) || id;
        if (row && row.dnp) return pr ? `<tr class="dnp"><td>${nm}</td><td colspan="5" class="dim">did not play (model had ${meanOf(pr.d.min).toFixed(0)} min)</td></tr>` : "";
        const c = (k) => { const v = row ? liveStat(row, k) : 0, pj = pr ? meanOf(pr.d[k]) : null; return `<td>${v}${pj != null ? `<span class="dim"> / ${pj.toFixed(1)}</span>` : ""}</td>`; };
        const lp = pr ? livePlayer(g, P, id, "pts", null) : null;
        return `<tr><td><span class="pl" data-pid="${id}" data-key="${liveKey(g)}">${nm}</span>${row && row.pf >= 5 ? ` <span class="bad" title="fouls">${row.pf} PF</span>` : ""}</td><td>${row ? row.min : 0}${pr ? `<span class="dim"> / ${meanOf(pr.d.min).toFixed(0)}</span>` : ""}</td>${c("pts")}${c("reb")}${c("ast")}<td>${lp && lp.pace != null && !lp.done ? lp.pace.toFixed(1) : "–"}</td></tr>`;
      }).join("");
      return `<div class="lbox"><div class="lboxh" style="color:${col(t)}">${t}</div><table><tr><th></th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th title="points he's on pace for: what he has plus his projected rate over the minutes he likely has left">PTS pace</th></tr>${rows}</table></div>`;
    }).join("") + `</div><p class="note">Actual / model projection. Pace = what he has plus the model's scoring rate for the minutes he likely has left.</p>`;
  }
})();
