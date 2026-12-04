// chess-multiplayer.js
// Random-opponent online chess for Campus Games (games.html).
// Uses the same Firebase project as the rest of the site (Firestore, free plan).
//
// How the "signal" works:
//   - Pressing "Multiplayer" first looks for another player's waiting signal
//     (a document in chess_matches with status "waiting") and joins it.
//   - If there is none, it creates its own waiting signal and waits.
//   - Signals keep a heartbeat; dead ones are ignored and cleaned up.
//   - Once two players are in the same match document, they play live.
(function () {
  'use strict';

  const FS_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
  const AUTH_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
  const COL = 'chess_matches';
  const HEARTBEAT_MS = 15000;   // how often we say "I'm still here"
  const FRESH_WAIT_MS = 50000;  // ignore waiting signals older than this
  const CLEAN_WAIT_MS = 65000;  // delete dead signals older than this
  const DISCONNECT_MS = 90000;  // opponent silent this long => we may claim the win

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const toast = (msg, type) => { try { UI.toast(msg, type || 'info'); } catch (e) { console.log(msg); } };

  // Original game functions (from games.html), kept so single-player still works
  const orig = {
    initNewChessGame: window.initNewChessGame,
    undoChessMove: window.undoChessMove,
    giveChessHint: window.giveChessHint,
    flipChessColor: window.flipChessColor,
    makeAIMove: window.makeAIMove,
    executeMove: window.executeMove,
    onSquareClick: window.onSquareClick,
    updateStatusUI: window.updateStatusUI,
    isGameOver: window.isGameOver,
    setChessMode: window.setChessMode,
    closeArena: window.closeArena
  };

  let fb = null; // { db, fs, auth, me, myName }

  const S = {
    searching: false, active: false, ready: false, ended: false,
    token: 0, matchId: null, isHost: false,
    myColor: 'w', oppName: 'Opponent', moves: [],
    applyingRemote: false, swapping: false, claiming: false,
    unsubWait: null, unsubScan: null, unsubMatch: null,
    hb: null, watchdog: null, overlay: null, overlayTimer: null,
    lastOppBeat: null, lastOppChange: 0
  };

  // ───────────── setup ─────────────
  async function init() {
    if (!fb) {
      const [cfg, fs, au] = await Promise.all([
        import('./firebase-config.js'), import(FS_URL), import(AUTH_URL)
      ]);
      fb = { db: cfg.db, auth: cfg.auth, fs: fs, au: au, me: null, myName: 'Student' };
    }
    let user = fb.auth.currentUser;
    if (!user) {
      user = await new Promise((resolve) => {
        const un = fb.au.onAuthStateChanged(fb.auth, (u) => { un(); resolve(u); });
      });
    }
    if (!user) { toast('Please sign in to play multiplayer.', 'warning'); return null; }
    fb.me = user.uid;
    let name = 'Student';
    try { const u = Auth.getUser(); name = (u && (u.name || u.fullName)) || user.displayName || 'Student'; } catch (e) { name = user.displayName || 'Student'; }
    fb.myName = String(name).slice(0, 40);
    return fb;
  }

  function ageMs(ts) { return ts && ts.toMillis ? Date.now() - ts.toMillis() : 0; }
  function createdMs(d) { const t = d.data().createdAt; return t && t.toMillis ? t.toMillis() : Date.now(); }
  function matchRef(id) { return fb.fs.doc(fb.db, COL, id); }
  function oppColor() { return S.myColor === 'w' ? 'b' : 'w'; }

  // ───────────── search overlay ─────────────
  function injectStyles() {
    if ($('mpStyles')) return;
    const st = document.createElement('style');
    st.id = 'mpStyles';
    st.textContent = `
      .mp-radar{position:relative;width:96px;height:96px;margin:0 auto 1.25rem;}
      .mp-radar span{position:absolute;inset:0;border-radius:50%;border:2px solid #818cf8;opacity:0;animation:mpPulse 2s infinite;}
      .mp-radar span:nth-child(2){animation-delay:.66s}.mp-radar span:nth-child(3){animation-delay:1.33s}
      .mp-radar i{position:absolute;inset:34px;border-radius:50%;background:#6366f1;box-shadow:0 0 18px #6366f1;}
      @keyframes mpPulse{0%{transform:scale(.3);opacity:.9}100%{transform:scale(1.2);opacity:0}}
      .chess-actions-grid.mp-on > .chess-btn:not(.mp-keep){display:none !important;}
    `;
    document.head.appendChild(st);
  }

  function showOverlay() {
    injectStyles();
    if (S.overlay) return;
    const o = document.createElement('div');
    o.id = 'mpSearchOverlay';
    o.style.cssText = 'position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(2,6,23,0.82);backdrop-filter:blur(4px);';
    o.innerHTML = `
      <div style="background:var(--bg-elevated,#111827);border:1px solid var(--border-default,#334155);border-radius:16px;padding:2rem 2.25rem;text-align:center;max-width:360px;width:90%;color:#fff;">
        <div class="mp-radar"><span></span><span></span><span></span><i></i></div>
        <h3 style="margin:0 0 .4rem;font-size:1.25rem;font-weight:800;">Searching for an opponent…</h3>
        <p style="margin:0 0 .25rem;color:var(--text-secondary,#94a3b8);font-size:.9rem;">Looking for another student who wants to play chess.</p>
        <p id="mpElapsed" style="margin:0 0 1.25rem;color:var(--text-muted,#64748b);font-size:.8rem;">0s</p>
        <button id="mpCancelBtn" class="btn btn-secondary" style="min-width:140px;">Cancel</button>
      </div>`;
    document.body.appendChild(o);
    $('mpCancelBtn').addEventListener('click', cancelSearch);
    S.overlay = o;
    const t0 = Date.now();
    S.overlayTimer = setInterval(() => {
      const el = $('mpElapsed'); if (el) el.textContent = Math.floor((Date.now() - t0) / 1000) + 's';
    }, 1000);
  }

  function hideOverlay() {
    if (S.overlayTimer) { clearInterval(S.overlayTimer); S.overlayTimer = null; }
    if (S.overlay) { S.overlay.remove(); S.overlay = null; }
  }

  function teardownSearch() {
    if (S.unsubWait) { S.unsubWait(); S.unsubWait = null; }
    if (S.unsubScan) { S.unsubScan(); S.unsubScan = null; }
    if (S.hb && !S.active) { clearInterval(S.hb); S.hb = null; }
  }

  // ───────────── matchmaking ─────────────
  async function start() {
    if (S.searching || S.active) return;
    let ok;
    try { ok = await init(); } catch (e) { console.error(e); toast('Could not connect. Please try again.', 'error'); return; }
    if (!ok) return;
    S.searching = true;
    S.token++;
    const token = S.token;
    showOverlay();
    try {
      const joined = await scanAndJoin(token);
      if (token !== S.token || !S.searching) return;
      if (joined) return;
      await hostWaiting(token);
    } catch (e) {
      console.error('Matchmaking error:', e);
      toast('Matchmaking failed. Please try again.', 'error');
      S.token++;
      S.searching = false;
      teardownSearch();
      hideOverlay();
    }
  }

  async function scanAndJoin(token) {
    const { collection, query, where, getDocs, deleteDoc } = fb.fs;
    const snap = await getDocs(query(collection(fb.db, COL), where('status', '==', 'waiting')));
    const cands = [];
    snap.forEach((d) => {
      const x = d.data();
      if (x.hostUid === fb.me) { deleteDoc(d.ref).catch(() => {}); return; } // my own leftover signal
      const age = ageMs(x.hostSeen);
      if (age > CLEAN_WAIT_MS) { deleteDoc(d.ref).catch(() => {}); return; }  // dead signal
      if (age <= FRESH_WAIT_MS) cands.push(d);
    });
    cands.sort((a, b) => createdMs(a) - createdMs(b));
    for (const c of cands) {
      if (token !== S.token) return false;
      if (await tryJoin(c.ref)) { beginMatch(c.id, false); return true; }
    }
    return false;
  }

  async function tryJoin(ref) {
    const { runTransaction, serverTimestamp } = fb.fs;
    try {
      await runTransaction(fb.db, async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists()) throw new Error('gone');
        const d = s.data();
        if (d.status !== 'waiting' || d.guestUid) throw new Error('taken');
        tx.update(ref, { guestUid: fb.me, guestName: fb.myName, status: 'playing', guestSeen: serverTimestamp() });
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  async function hostWaiting(token) {
    const { collection, addDoc, updateDoc, deleteDoc, onSnapshot, query, where, serverTimestamp } = fb.fs;
    const hostColor = Math.random() < 0.5 ? 'w' : 'b';
    const ref = await addDoc(collection(fb.db, COL), {
      game: 'chess', status: 'waiting',
      hostUid: fb.me, hostName: fb.myName, hostColor: hostColor,
      guestUid: null, guestName: null,
      turn: 'w', moves: [],
      createdAt: serverTimestamp(), hostSeen: serverTimestamp(), guestSeen: null,
      winner: null, endReason: null
    });
    if (token !== S.token) { deleteDoc(ref).catch(() => {}); return; }
    S.matchId = ref.id;
    S.isHost = true;

    // keep the signal alive
    S.hb = setInterval(() => {
      updateDoc(ref, { hostSeen: serverTimestamp() }).catch(() => {});
    }, HEARTBEAT_MS);

    // someone joined my signal
    S.unsubWait = onSnapshot(ref, (snap) => {
      if (token !== S.token || !snap.exists()) return;
      if (snap.data().status === 'playing') beginMatch(ref.id, true);
    });

    // two waiting players at the same moment: the one with the larger id joins the smaller one
    S.unsubScan = onSnapshot(query(collection(fb.db, COL), where('status', '==', 'waiting')), (snap) => {
      if (token !== S.token || S.swapping || S.active) return;
      snap.forEach((d) => {
        if (S.swapping || d.id === ref.id) return;
        const x = d.data();
        if (x.hostUid === fb.me || x.guestUid) return;
        if (ageMs(x.hostSeen) > FRESH_WAIT_MS) return;
        if (d.id < ref.id) trySwap(ref, d.ref, token);
      });
    });
  }

  async function trySwap(myRef, otherRef, token) {
    if (S.swapping) return;
    S.swapping = true;
    const { runTransaction, serverTimestamp } = fb.fs;
    try {
      await runTransaction(fb.db, async (tx) => {
        const mine = await tx.get(myRef);
        const other = await tx.get(otherRef);
        if (!mine.exists() || mine.data().status !== 'waiting' || mine.data().guestUid) throw new Error('mine-gone');
        if (!other.exists() || other.data().status !== 'waiting' || other.data().guestUid) throw new Error('other-gone');
        tx.delete(myRef);
        tx.update(otherRef, { guestUid: fb.me, guestName: fb.myName, status: 'playing', guestSeen: serverTimestamp() });
      });
      if (token === S.token) { teardownSearch(); beginMatch(otherRef.id, false); }
    } catch (e) {
      /* someone else got there first; keep waiting */
    } finally {
      S.swapping = false;
    }
  }

  async function cancelSearch() {
    const id = S.matchId, wasHost = S.isHost;
    S.token++;
    S.searching = false;
    teardownSearch();
    hideOverlay();
    if (id && wasHost && !S.active) {
      const { deleteDoc, getDoc } = fb.fs;
      try {
        await deleteDoc(matchRef(id));
      } catch (e) {
        // Someone joined at the very last moment: just start the game
        try {
          const s = await getDoc(matchRef(id));
          if (s.exists() && s.data().status === 'playing') { beginMatch(id, true); return; }
        } catch (_) { /* ignore */ }
      }
      S.matchId = null;
    }
  }

  // ───────────── the live match ─────────────
  function beginMatch(matchId, isHost) {
    teardownSearch();
    hideOverlay();
    S.searching = false;
    S.active = true;
    S.ready = false;
    S.ended = false;
    S.matchId = matchId;
    S.isHost = isHost;
    S.moves = [];
    S.lastOppBeat = null;
    S.lastOppChange = Date.now();
    S.unsubMatch = fb.fs.onSnapshot(matchRef(matchId), handleSnapshot);
  }

  function setupBoard(d) {
    S.myColor = S.isHost ? d.hostColor : (d.hostColor === 'w' ? 'b' : 'w');
    S.oppName = (S.isHost ? d.guestName : d.hostName) || 'Opponent';
    playerColor = S.myColor;          // from games.html: which side is shown at the bottom
    orig.initNewChessGame();          // fresh board (AI move is blocked while multiplayer is active)
    S.ready = true;
    applyMpUi();

    const { updateDoc, serverTimestamp } = fb.fs;
    const field = S.isHost ? 'hostSeen' : 'guestSeen';
    S.hb = setInterval(() => {
      if (S.ended) return;
      updateDoc(matchRef(S.matchId), { [field]: serverTimestamp() }).catch(() => {});
    }, HEARTBEAT_MS);
    S.watchdog = setInterval(() => {
      if (S.ended || S.claiming) return;
      if (Date.now() - S.lastOppChange > DISCONNECT_MS) claimWin();
    }, 5000);

    toast(`Matched with ${S.oppName}! You play ${S.myColor === 'w' ? 'White' : 'Black'}.`, 'success');
  }

  function handleSnapshot(snap) {
    if (!S.active) return;
    if (!snap.exists()) { if (!S.ended) endUnexpected(); return; }
    const d = snap.data();
    if (d.status === 'waiting') return;
    if (!S.ready) setupBoard(d);

    // opponent heartbeat watching
    const oppSeen = S.isHost ? d.guestSeen : d.hostSeen;
    const ms = oppSeen && oppSeen.toMillis ? oppSeen.toMillis() : null;
    if (ms !== S.lastOppBeat) { S.lastOppBeat = ms; S.lastOppChange = Date.now(); }

    // apply moves we have not played yet
    const moves = d.moves || [];
    let applied = false;
    for (let i = S.moves.length; i < moves.length; i++) {
      if (!applyRemote(moves[i])) break;
      applied = true;
    }
    if (applied) { renderChessBoard(); isGameOver(); }

    if (d.status === 'finished' && !S.ended) {
      S.ended = true;
      finishUi(d);
    }
  }

  function applyRemote(str) {
    const p = String(str).split(',').map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 7)) return false;
    const [fr, fc, tr, tc] = p;
    const piece = chessBoard[fr][fc];
    if (!piece || piece[0] !== currentTurn) { toast('Received an invalid move from your opponent.', 'warning'); return false; }
    const legal = getLegalMovesForPiece(chessBoard, fr, fc).some((m) => m.r === tr && m.c === tc);
    if (!legal) { toast('Received an illegal move from your opponent.', 'warning'); return false; }
    S.applyingRemote = true;
    try {
      selectedSquare = null; legalMovesForSelected = []; hintMove = null;
      window.executeMove({ from: { r: fr, c: fc }, to: { r: tr, c: tc } });
    } finally {
      S.applyingRemote = false;
    }
    S.moves.push(String(str));
    return true;
  }

  async function sendMove(move, moverColor) {
    const str = `${move.from.r},${move.from.c},${move.to.r},${move.to.c}`;
    S.moves.push(str);
    const next = currentTurn; // already switched by executeMove
    const payload = { moves: S.moves.slice(), turn: next };
    if (getAllLegalMoves(chessBoard, next).length === 0) {
      const check = isKingInCheck(chessBoard, next);
      payload.status = 'finished';
      payload.winner = check ? moverColor : 'draw';
      payload.endReason = check ? 'checkmate' : 'stalemate';
    }
    try {
      await fb.fs.updateDoc(matchRef(S.matchId), payload);
    } catch (e) {
      console.error('Move send failed:', e);
      toast('Could not send your move. Check your connection.', 'error');
    }
  }

  async function resign() {
    if (!S.active || S.ended) return;
    if (!confirm('Resign this match? Your opponent will win.')) return;
    try {
      await fb.fs.updateDoc(matchRef(S.matchId), { status: 'finished', winner: oppColor(), endReason: 'resign' });
    } catch (e) { toast('Could not resign. Check your connection.', 'error'); }
  }

  async function claimWin() {
    S.claiming = true;
    try {
      await fb.fs.updateDoc(matchRef(S.matchId), { status: 'finished', winner: S.myColor, endReason: 'disconnect' });
    } catch (e) {
      // opponent is still alive on the server: wait before checking again
      S.lastOppChange = Date.now() - DISCONNECT_MS + 15000;
    } finally {
      S.claiming = false;
    }
  }

  function endUnexpected() {
    S.ended = true;
    stopMatchTimers();
    const st = $('matchStatusText'), sub = $('matchSubStatus');
    if (st) st.innerHTML = '⚠️ <span>The match was closed.</span>';
    if (sub) sub.textContent = 'You can look for a new opponent.';
    showEndButtons();
  }

  function stopMatchTimers() {
    if (S.hb) { clearInterval(S.hb); S.hb = null; }
    if (S.watchdog) { clearInterval(S.watchdog); S.watchdog = null; }
  }

  function awardWinIfFair(d) {
    // Only count resign/disconnect wins from real games (10+ moves) so points can't be farmed
    if ((d.moves || []).length < 10) return;
    try {
      if (typeof addPoints === 'function') addPoints(200);
      const g = loadGamesData();
      g.chessWins = (g.chessWins || 0) + 1;
      saveGamesData(g);
      checkAchievements();
    } catch (e) { /* ignore */ }
  }

  function finishUi(d) {
    stopMatchTimers();
    const st = $('matchStatusText'), sub = $('matchSubStatus');
    const iWon = d.winner === S.myColor;
    if (d.endReason === 'resign') {
      if (iWon) { st.innerHTML = `🏳️ <span>${esc(S.oppName)} resigned. You win!</span>`; sub.textContent = 'Good game!'; awardWinIfFair(d); }
      else { st.innerHTML = '🏳️ <span>You resigned.</span>'; sub.textContent = 'Better luck next time.'; }
    } else if (d.endReason === 'disconnect') {
      if (iWon) { st.innerHTML = `📡 <span>${esc(S.oppName)} disconnected. You win!</span>`; sub.textContent = 'Your opponent left the match.'; awardWinIfFair(d); }
      else { st.innerHTML = '📡 <span>You were disconnected.</span>'; sub.textContent = 'The match was awarded to your opponent.'; }
    }
    const badge = $('playerStatusBadge'); if (badge) { badge.textContent = 'Match over'; badge.style.color = '#94a3b8'; }
    const ai = $('aiPlayerStatus'); if (ai) ai.textContent = 'Match over';
    showEndButtons();
  }

  // ───────────── interface ─────────────
  function applyMpUi() {
    document.querySelectorAll('.chess-mode-pill').forEach((b) => b.classList.toggle('active', b.dataset.mode === 'multiplayer'));
    const desc = $('modeDescriptionText'); if (desc) desc.innerHTML = `🌐 <strong>Multiplayer:</strong> Live match vs ${esc(S.oppName)}.`;
    const eng = $('modeEngineBadge'); if (eng) eng.textContent = 'Live match';
    const aiName = $('aiPlayerName'); if (aiName) aiName.textContent = S.oppName;
    const av = document.querySelector('#chessArena .player-strip .player-avatar'); if (av) av.textContent = '🧑‍🎓';
    const me = $('playerName'); if (me) me.textContent = `${fb.myName} (${S.myColor === 'w' ? 'White' : 'Black'})`;

    const grid = document.querySelector('#chessArena .chess-actions-grid');
    if (grid) {
      grid.classList.add('mp-on');
      grid.querySelectorAll('.mp-keep').forEach((n) => n.remove());
      const b = document.createElement('button');
      b.className = 'chess-btn mp-keep'; b.id = 'btnMpResign';
      b.innerHTML = '<span>🏳️</span> Resign';
      b.addEventListener('click', resign);
      grid.prepend(b);
    }
    window.updateStatusUI();
  }

  function showEndButtons() {
    const grid = document.querySelector('#chessArena .chess-actions-grid');
    if (!grid) return;
    grid.querySelectorAll('.mp-keep').forEach((n) => n.remove());
    const next = document.createElement('button');
    next.className = 'chess-btn btn-accent mp-keep'; next.id = 'btnMpNext';
    next.innerHTML = '<span>🌐</span> Find New Opponent';
    next.addEventListener('click', () => { leave(false); start(); });
    const back = document.createElement('button');
    back.className = 'chess-btn mp-keep'; back.id = 'btnMpBack';
    back.innerHTML = '<span>🤖</span> Back to AI';
    back.addEventListener('click', () => leave(true));
    grid.prepend(back); grid.prepend(next);
  }

  function leave(restoreAI) {
    stopMatchTimers();
    if (S.unsubMatch) { S.unsubMatch(); S.unsubMatch = null; }
    teardownSearch();
    S.active = false; S.ready = false; S.ended = false; S.matchId = null; S.moves = [];
    const grid = document.querySelector('#chessArena .chess-actions-grid');
    if (grid) { grid.classList.remove('mp-on'); grid.querySelectorAll('.mp-keep').forEach((n) => n.remove()); }
    const av = document.querySelector('#chessArena .player-strip .player-avatar'); if (av) av.textContent = '🤖';
    playerColor = 'w';
    if (restoreAI) {
      orig.setChessMode('training');
      orig.initNewChessGame();
      const me = $('playerName'); if (me) me.textContent = 'You (White)';
    }
  }

  // ───────────── hooks into the existing chess code ─────────────
  const busy = () => S.active || S.searching;

  window.initNewChessGame = function () {
    if (S.active) { toast('Use Resign, or Find New Opponent when the match ends.', 'info'); return; }
    return orig.initNewChessGame.apply(this, arguments);
  };
  window.undoChessMove = function () { if (S.active) return; return orig.undoChessMove.apply(this, arguments); };
  window.giveChessHint = function () { if (S.active) return; return orig.giveChessHint.apply(this, arguments); };
  window.flipChessColor = function () { if (S.active) return; return orig.flipChessColor.apply(this, arguments); };
  window.makeAIMove = function () { if (S.active || S.searching) return; return orig.makeAIMove.apply(this, arguments); };

  window.onSquareClick = function (r, c) {
    if (S.active && (S.ended || !S.ready)) return;
    return orig.onSquareClick.call(this, r, c);
  };

  window.executeMove = function (move) {
    const p = chessBoard[move.from.r][move.from.c];
    const color = p ? p[0] : null;
    orig.executeMove.apply(this, arguments);
    if (S.active && S.ready && !S.applyingRemote && !S.ended) sendMove(move, color);
  };

  window.updateStatusUI = function () {
    orig.updateStatusUI.apply(this, arguments);
    if (!S.active || !S.ready) return;
    try {
      const ck = isKingInCheck(chessBoard, currentTurn);
      const mine = currentTurn === playerColor;
      const tn = currentTurn === 'w' ? 'White' : 'Black';
      const st = $('matchStatusText'), sub = $('matchSubStatus'), ai = $('aiPlayerStatus');
      if (st && !ck) st.innerHTML = `<span>${mine ? '🟢' : '⏳'}</span> <span>${mine ? 'Your turn (' + tn + ')' : esc(S.oppName) + "'s turn"}</span>`;
      if (sub) sub.textContent = mine ? (ck ? 'Protect your King!' : 'Select a piece.') : 'Waiting for your opponent…';
      if (ai) ai.textContent = mine ? 'Waiting' : 'Thinking… ⏳';
    } catch (e) { /* ignore */ }
  };

  window.isGameOver = function () {
    const over = orig.isGameOver.apply(this, arguments);
    if (over && S.active) {
      const sub = $('matchSubStatus');
      if (sub) sub.textContent = sub.textContent
        .replace('You defeated the AI!', `You defeated ${S.oppName}!`)
        .replace('AI wins. Try again!', `${S.oppName} wins. Good game!`);
    }
    return over;
  };

  window.setChessMode = function (mode) {
    if (busy()) {
      if (S.searching) cancelSearch();
      else if (S.active && !S.ended) {
        if (!confirm('Leave the multiplayer match? You will forfeit.')) return;
        fb.fs.updateDoc(matchRef(S.matchId), { status: 'finished', winner: oppColor(), endReason: 'resign' }).catch(() => {});
      }
      leave(false);
    }
    return orig.setChessMode.call(this, mode);
  };

  window.closeArena = function () {
    if (S.searching) cancelSearch();
    if (S.active) {
      if (!S.ended) {
        if (!confirm('Leave the multiplayer match? You will forfeit.')) return;
        fb.fs.updateDoc(matchRef(S.matchId), { status: 'finished', winner: oppColor(), endReason: 'resign' }).catch(() => {});
      }
      leave(true);
    }
    return orig.closeArena.apply(this, arguments);
  };

  window.ChessMP = {
    start: start,
    cancel: cancelSearch,
    resign: resign,
    leave: leave,
    isActive: () => S.active
  };
})();
