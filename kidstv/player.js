// KidsTV player page: a YouTube IFrame player driven by the KidsTV app through postMessage.
// ES5 only (it runs on the TV's browser engine, Tizen 5.5 = Chromium 69).
//
// app -> page  { kids: 1, cmd: 'load', videoId, start }      play a video
//              { kids: 1, cmd: 'play' | 'pause' | 'toggle' | 'stop' }
//              { kids: 1, cmd: 'seek', delta }                 relative seek in seconds
//              { kids: 1, cmd: 'list', list, req }             video ids of a playlist
//              { kids: 1, cmd: 'live', channel }               a channel's live broadcast (UC…)
//              { kids: 1, cmd: 'ping' }
// page -> app  { kids: 1, ev: 'hello', version }               page loaded (also the answer to ping)
//              { kids: 1, ev: 'ready' }                        YouTube API loaded
//              { kids: 1, ev: 'apifail' }                      the YouTube API did not load
//              { kids: 1, ev: 'state', state, videoId, title, time, duration }
//              { kids: 1, ev: 'time', videoId, time, duration } once a second while playing
//              { kids: 1, ev: 'error', code, videoId }
//              { kids: 1, ev: 'list', req, list, ids } | { ..., error }
//              { kids: 1, ev: 'key', keyCode }                 a key that reached this page instead of the app
(function () {
  'use strict';
  var VERSION = 4;
  var parentWin = window.parent;
  var apiReady = false;
  var player = null;
  var playerReady = false;
  var liveMode = false; // the player was created on a channel's live broadcast
  var stopWhenReady = false; // "stop" came before the player was ready
  var pendingLoad = null;
  var curId = null;
  var tickTimer = null;
  var waiting = []; // commands received before the API was ready
  var listQueue = [];
  var listBusy = false;
  var STATES = { '-1': 'unstarted', '0': 'ended', '1': 'playing', '2': 'paused', '3': 'buffering', '5': 'cued' };

  function send(o) {
    o.kids = 1;
    try { parentWin.postMessage(o, '*'); } catch (e) {}
  }

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

  function info() {
    var d = {};
    try { d = player.getVideoData() || {}; } catch (e) {}
    var t = 0, dur = 0;
    try { t = num(player.getCurrentTime()); dur = num(player.getDuration()); } catch (e2) {}
    return { videoId: d.video_id || curId, title: d.title || '', time: t, duration: dur };
  }

  function startTick() {
    stopTick();
    tickTimer = setInterval(function () {
      var i = info();
      send({ ev: 'time', videoId: i.videoId, time: i.time, duration: i.duration });
    }, 1000);
  }
  function stopTick() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

  // No captions, ever: YouTube may switch them on by itself (viewer's language, auto captions)
  function noCaptions() {
    if (!player) return;
    try { player.unloadModule('captions'); } catch (e) {}
    try { player.unloadModule('cc'); } catch (e2) {}
    try { player.setOption('captions', 'track', {}); } catch (e3) {}
  }

  // Created as soon as the API is ready, without a video: the first episode starts faster
  function createPlayer(videoId, start, extraVars) {
    var opts = {
      width: '100%',
      height: '100%',
      playerVars: {
        autoplay: 1, controls: 0, disablekb: 1, fs: 0, iv_load_policy: 3, rel: 0, playsinline: 1,
        modestbranding: 1, cc_load_policy: 0, hl: 'ar', start: Math.floor(start || 0)
      },
      events: {
        onReady: function () {
          playerReady = true;
          noCaptions();
          if (stopWhenReady) { stopWhenReady = false; pendingLoad = null; try { player.stopVideo(); } catch (e0) {} return; }
          if (videoId) { try { player.playVideo(); } catch (e) {} }
          if (pendingLoad) { var p = pendingLoad; pendingLoad = null; load(p.videoId, p.start); }
        },
        onApiChange: noCaptions,
        onStateChange: function (e) {
          var s = STATES[String(e.data)] || String(e.data);
          if (s === 'playing' || s === 'buffering') noCaptions();
          var i = info();
          if (s === 'playing') startTick(); else stopTick();
          send({ ev: 'state', state: s, videoId: i.videoId, title: i.title, time: i.time, duration: i.duration });
        },
        onError: function (e) {
          stopTick();
          send({ ev: 'error', code: e.data, videoId: curId });
        }
      }
    };
    if (videoId) opts.videoId = videoId;
    for (var k in extraVars || {}) if (extraVars.hasOwnProperty(k)) opts.playerVars[k] = extraVars[k];
    player = new YT.Player('yt-p', opts);
  }

  // a live broadcast is embedded as "live_stream" of a channel: the player is created anew for it,
  // and anew again for the next ordinary video
  function resetPlayer() {
    stopTick();
    try { if (player) player.destroy(); } catch (e) {}
    player = null; playerReady = false; pendingLoad = null;
    document.getElementById('yt').innerHTML = '<div id="yt-p"></div>';
  }
  function live(channel) {
    if (!/^UC[\w-]{22}$/.test(String(channel || ''))) { send({ ev: 'error', code: 2, videoId: null }); return; }
    resetPlayer();
    curId = null;
    stopWhenReady = false;
    liveMode = true;
    createPlayer('live_stream', 0, { channel: channel });
  }

  function load(videoId, start) {
    if (!/^[\w-]{11}$/.test(String(videoId || ''))) { send({ ev: 'error', code: 2, videoId: videoId }); return; }
    curId = videoId;
    stopWhenReady = false;
    if (liveMode) { resetPlayer(); liveMode = false; }
    if (!player) { createPlayer(videoId, start); return; }
    if (!playerReady) { pendingLoad = { videoId: videoId, start: start }; return; }
    try { player.loadVideoById({ videoId: videoId, startSeconds: Math.floor(start || 0) }); } catch (e) {}
  }

  // ---- playlist listing: a throw-away hidden player per playlist, one at a time ----
  function nextList() {
    if (listBusy || !listQueue.length) return;
    listBusy = true;
    var job = listQueue.shift();
    var host = document.getElementById('lister');
    host.innerHTML = '<div id="lister-p"></div>';
    var done = false, poll = null, lp = null;
    var timeout = setTimeout(function () { finish(null, 'timeout'); }, 20000);
    function finish(ids, error) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      if (poll) clearInterval(poll);
      try { if (lp) lp.destroy(); } catch (e) {}
      host.innerHTML = '';
      var msg = { ev: 'list', req: job.req, list: job.list };
      if (ids) msg.ids = ids; else msg.error = error || 'failed';
      send(msg);
      listBusy = false;
      setTimeout(nextList, 0);
    }
    try {
      lp = new YT.Player('lister-p', {
        width: 480,
        height: 270,
        playerVars: { listType: 'playlist', list: job.list, autoplay: 0, controls: 0, mute: 1 },
        events: {
          onReady: function () {
            var tries = 0;
            poll = setInterval(function () {
              var ids = null;
              try { ids = lp.getPlaylist(); } catch (e) {}
              if (ids && ids.length) finish(ids.slice(0));
              else if (++tries > 40) finish(null, 'empty');
            }, 250);
          },
          onError: function (e) { finish(null, 'yt' + e.data); }
        }
      });
    } catch (e) { finish(null, 'exception'); }
  }

  function run(m) {
    var c = m.cmd;
    if (c === 'ping') { send({ ev: 'hello', version: VERSION }); if (apiReady) send({ ev: 'ready' }); return; }
    if (!apiReady && (c === 'load' || c === 'list' || c === 'live')) { waiting.push(m); return; }
    if (c === 'load') { load(m.videoId, m.start); return; }
    if (c === 'live') { live(m.channel); return; }
    if (c === 'list') {
      if (!/^[\w-]{10,64}$/.test(String(m.list || ''))) { send({ ev: 'list', req: m.req, list: m.list, error: 'bad id' }); return; }
      listQueue.push({ list: m.list, req: m.req });
      nextList();
      return;
    }
    if (c === 'stop') {
      stopTick(); curId = null; pendingLoad = null;
      if (liveMode) { resetPlayer(); liveMode = false; createPlayer(null, 0); return; } // no broadcast left running
      if (player && !playerReady) { stopWhenReady = true; return; }
    }
    if (!player || !playerReady) return;
    try {
      if (c === 'play') player.playVideo();
      else if (c === 'pause') player.pauseVideo();
      else if (c === 'toggle') { if (player.getPlayerState() === 1) player.pauseVideo(); else player.playVideo(); }
      else if (c === 'stop') { stopTick(); player.stopVideo(); curId = null; if (liveMode) { resetPlayer(); liveMode = false; createPlayer(null, 0); } }
      else if (c === 'seek') {
        var t = num(player.getCurrentTime()) + num(m.delta);
        player.seekTo(Math.max(0, t), true);
      }
    } catch (e) {}
  }

  window.addEventListener('message', function (e) {
    if (e.source !== parentWin) return;
    var m = e.data;
    if (!m || m.kids !== 1 || typeof m.cmd !== 'string') return;
    run(m);
  });

  // The app keeps the focus; if a key still lands here, hand it back
  document.addEventListener('keydown', function (e) {
    send({ ev: 'key', keyCode: e.keyCode });
    e.preventDefault();
  });

  window.onYouTubeIframeAPIReady = function () {
    apiReady = true;
    if (!player) createPlayer(null, 0);
    send({ ev: 'ready' });
    var w = waiting; waiting = [];
    for (var i = 0; i < w.length; i++) run(w[i]);
  };

  var apiTimer = setTimeout(function () { if (!apiReady) send({ ev: 'apifail' }); }, 20000);
  var s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = function () { clearTimeout(apiTimer); send({ ev: 'apifail' }); };
  document.head.appendChild(s);
  send({ ev: 'hello', version: VERSION });
})();
