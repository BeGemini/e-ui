/* BBC 6 Minute English 逐句播放器 - MAIN world 主逻辑 */
(() => {
  if (window.__spMainController) {
    window.__spMainController.toggle();
    return;
  }

  let state = null;
  let panel = null;
  let launcher = null;
  let cachedData = null;
  const $ = id => document.getElementById(id);

  async function fetchSubtitlesAndParse() {
    const iframe = document.querySelector('iframe[src*="emp.bbc.co.uk"]') || document.querySelector('iframe');
    if (!iframe) throw new Error('未找到视频播放器 iframe');

    const getPidFromDom = () => {
      try {
        const iDoc = iframe.contentDocument;
        if (!iDoc) return null;
        const s = Array.from(iDoc.querySelectorAll('script[src*="mediaselector"]')).map(x => x.src)[0];
        const m = s && s.match(/urn:bbc:pips:pid:([a-z0-9]+)/);
        return m ? m[1] : null;
      } catch (e) { return null; }
    };

    let pid = getPidFromDom();
    if (!pid) {
      try {
        const res = iframe.contentWindow.performance.getEntriesByType('resource').map(e => e.name);
        const ms = res.find(u => u.includes('mediaselector') && u.includes('urn:bbc:pips:pid:'));
        const m = ms && ms.match(/urn:bbc:pips:pid:([a-z0-9]+)/);
        if (m) pid = m[1];
      } catch (e) {}
    }
    if (!pid) throw new Error('还没读到视频 PID，请先点一下页面任意位置，再点一次插件图标重试');

    const iWin = iframe.contentWindow;
    const msUrl = 'https://open.live.bbc.co.uk/mediaselector/6/select/version/3.0/mediaset/legacy-pc/cvid/urn:bbc:pips:pid:' + pid + '/format/json';
    const fetchText = async url => {
      try {
        const r = await iWin.fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.text();
      } catch (e) {
        const r = await fetch(url);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return await r.text();
      }
    };

    const msJson = JSON.parse(await fetchText(msUrl));
    const cap = msJson.media.find(m => m.kind === 'captions');
    if (!cap) throw new Error('该视频没有提供字幕轨道');
    const subUrl = cap.connection.find(c => c.protocol === 'https').href;

    const xmlText = await fetchText(subUrl);
    const xml = new DOMParser().parseFromString(xmlText, 'application/xml');
    const toSec = t => {
      const p = t.trim().split(':').map(Number);
      return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : Number(t);
    };
    const cues = Array.from(xml.getElementsByTagNameNS('*', 'p')).map(p => ({
      start: toSec(p.getAttribute('begin')),
      end: toSec(p.getAttribute('end')),
      text: (Array.from(p.getElementsByTagNameNS('*', 'span'))
              .map(s => s.textContent.trim()).filter(Boolean).join(' ')
            || p.textContent.trim()).replace(/\s+/g, ' ')
    })).filter(c => c.text);

    const sentences = [];
    let cur = null;
    const endsSentence = txt => /[.?!…]+$/.test(txt.trim()) || /[.?!…]+["'”’)\]]+$/.test(txt.trim());
    for (const c of cues) {
      if (!cur) cur = { start: c.start, end: c.end, text: c.text };
      else { cur.end = c.end; cur.text += ' ' + c.text; }
      if (endsSentence(c.text)) {
        cur.text = cur.text.replace(/\s+/g, ' ').trim();
        sentences.push(cur);
        cur = null;
      }
    }
    if (cur) sentences.push(cur);

    cachedData = { pid, cues, sentences, iframe };
    return cachedData;
  }

  function fmt(t) {
    const m = Math.floor(t / 60), s = (t % 60).toFixed(1).padStart(4, '0');
    return m + ':' + s;
  }

  function buildPanel(data) {
    const iframe = data.iframe;
    const iDoc = iframe.contentDocument;
    if (panel) panel.remove();
    state = {
      mode: 'sentence', idx: 0, playing: false, autoPause: true, internalPause: false, timer: null
    };
    const list = () => state.mode === 'sentence' ? data.sentences : data.cues;
    const getVideo = () => Array.from(iDoc.querySelectorAll('video')).find(v => v.currentSrc) || iDoc.querySelector('video');

    panel = document.createElement('div');
    panel.id = 'bbc-sp-panel';
    panel.style.cssText = 'position:fixed;right:16px;bottom:16px;width:410px;background:#fff;border-radius:14px;box-shadow:0 8px 32px rgba(0,0,0,0.28);border:1px solid #d8d8d8;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;color:#1a1a1a;overflow:hidden;';
    panel.innerHTML = `
      <div id="sp-header" style="background:#0f2942;color:#fff;padding:9px 14px;display:flex;align-items:center;justify-content:space-between;cursor:move;" title="按住拖拽移动面板">
        <div style="font-weight:600;font-size:14px;">🎬 逐句播放 · ${data.sentences.length} 句</div>
        <div style="display:flex;gap:8px;">
          <button id="sp-collapse" style="background:rgba(255,255,255,0.15);color:#fff;border:none;border-radius:6px;width:26px;height:24px;cursor:pointer;font-size:14px;">—</button>
          <button id="sp-hide" style="background:rgba(255,255,255,0.15);color:#fff;border:none;border-radius:6px;width:26px;height:24px;cursor:pointer;font-size:14px;">✕</button>
        </div>
      </div>
      <div id="sp-body" style="padding:12px 14px;">
        <div style="display:flex;gap:6px;margin-bottom:10px;">
          <button class="sp-mode" data-mode="sentence" style="flex:1;padding:5px;border-radius:6px;border:1px solid #0f2942;cursor:pointer;font-size:12px;background:#0f2942;color:#fff;">完整句子 (${data.sentences.length})</button>
          <button class="sp-mode" data-mode="cue" style="flex:1;padding:5px;border-radius:6px;border:1px solid #0f2942;cursor:pointer;font-size:12px;background:#fff;color:#0f2942;">字幕条 (${data.cues.length})</button>
        </div>
        <div style="background:#f4f7fa;border:1px solid #e1e8f0;border-radius:10px;padding:10px 12px;margin-bottom:10px;">
          <div style="display:flex;justify-content:space-between;font-size:12px;color:#555;margin-bottom:6px;">
            <span id="sp-pos"></span><span id="sp-time"></span>
          </div>
          <div id="sp-text" style="font-size:16px;line-height:1.5;font-weight:500;min-height:48px;"></div>
          <div id="sp-status" style="font-size:12px;color:#b00020;margin-top:6px;height:16px;"></div>
        </div>
        <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin-bottom:10px;">
          <button id="sp-prev" style="padding:8px 4px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer;font-size:13px;">⏮ 上一句</button>
          <button id="sp-play" style="padding:8px 4px;border-radius:8px;border:1px solid #0f2942;background:#0f2942;color:#fff;cursor:pointer;font-size:13px;font-weight:600;">▶ 播放</button>
          <button id="sp-replay" style="padding:8px 4px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer;font-size:13px;">🔁 重播</button>
          <button id="sp-next" style="padding:8px 4px;border-radius:8px;border:1px solid #ccc;background:#fff;cursor:pointer;font-size:13px;">⏭ 下一句</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;font-size:12px;color:#333;margin-bottom:10px;flex-wrap:wrap;gap:6px;">
          <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" id="sp-autopause" checked style="margin:0;">播完一句自动暂停</label>
          <label style="display:flex;align-items:center;gap:4px;">倍速
            <select id="sp-speed" style="padding:2px 4px;border-radius:4px;border:1px solid #ccc;">
              <option value="0.5">0.5x</option><option value="0.8">0.8x</option><option value="1" selected>1.0x</option><option value="1.2">1.2x</option><option value="1.5">1.5x</option>
            </select>
          </label>
        </div>
        <div id="sp-list" style="max-height:170px;overflow-y:auto;border:1px solid #e5e5e5;border-radius:8px;"></div>
        <div style="font-size:11px;color:#777;margin-top:8px;line-height:1.4;">快捷键：空格 播放/暂停 · → 下一句 · ← 上一句 · R 重播</div>
      </div>
    `;
    document.body.appendChild(panel);

    function renderList() {
      $('sp-list').innerHTML = list().map((s, i) =>
        '<div data-i="' + i + '" class="sp-item" style="padding:6px 8px;font-size:12px;line-height:1.4;cursor:pointer;border-bottom:1px solid #f0f0f0;' + (i === state.idx ? 'background:#e3f0ff;font-weight:600;' : '') + '">' +
        '<span style="color:#667;font-size:11px;margin-right:6px;">' + (i + 1) + '. [' + fmt(s.start) + ']</span>' + s.text.replace(/</g, '&lt;') + '</div>'
      ).join('');
    }

    function render() {
      const items = list(), seg = items[state.idx];
      $('sp-pos').textContent = '第 ' + (state.idx + 1) + ' / ' + items.length + (state.mode === 'sentence' ? ' 句' : ' 条');
      $('sp-time').textContent = fmt(seg.start) + ' – ' + fmt(seg.end);
      $('sp-text').textContent = seg.text;
      $('sp-play').textContent = state.playing ? '⏸ 暂停' : '▶ 播放';
      $('sp-status').textContent = (!state.playing && state.autoPause) ? '已暂停 · 按「下一句」或 → 继续' : '';
      panel.querySelectorAll('.sp-mode').forEach(b => {
        const active = b.dataset.mode === state.mode;
        b.style.background = active ? '#0f2942' : '#fff';
        b.style.color = active ? '#fff' : '#0f2942';
      });
      panel.querySelectorAll('#sp-list .sp-item').forEach(el => {
        const i = Number(el.dataset.i);
        el.style.background = i === state.idx ? '#e3f0ff' : '';
        el.style.fontWeight = i === state.idx ? '600' : '';
      });
      const activeEl = $('sp-list').querySelector('[data-i="' + state.idx + '"]');
      if (activeEl) activeEl.scrollIntoView({ block: 'nearest' });
    }

    function safePause(v) {
      state.internalPause = true;
      v.pause();
      setTimeout(() => { state.internalPause = false; }, 50);
    }

    function startTicker() {
      clearInterval(state.timer);
      state.timer = setInterval(() => {
        const v = getVideo();
        if (!v || !state.playing) return;
        const items = list();
        const seg = items[state.idx];
        if (v.currentTime >= seg.end - 0.02 || v.ended) {
          if (state.autoPause) {
            safePause(v);
            state.playing = false;
            render();
          } else if (state.idx < items.length - 1) {
            state.idx++;
            const next = items[state.idx];
            if (v.currentTime < next.start - 0.3) v.currentTime = Math.max(0, next.start - 0.04);
            render();
          } else {
            safePause(v);
            state.playing = false;
            render();
          }
        }
      }, 40);
    }

    function playSeg(i) {
      const items = list();
      state.idx = Math.max(0, Math.min(items.length - 1, i));
      const seg = items[state.idx];
      const v = getVideo();
      if (!v) return;
      v.currentTime = Math.max(0, seg.start - 0.04);
      v.playbackRate = Number($('sp-speed').value) || 1;
      state.playing = true;
      const p = v.play();
      if (p && p.catch) p.catch(() => {
        const btn = iDoc.querySelector('button.p_playButton');
        if (btn) btn.click();
      });
      render();
      startTicker();
    }

    function pauseSeg() {
      const v = getVideo();
      if (v) safePause(v);
      state.playing = false;
      render();
    }

    $('sp-prev').onclick = () => playSeg(state.idx - 1);
    $('sp-next').onclick = () => playSeg(state.idx + 1);
    $('sp-replay').onclick = () => playSeg(state.idx);
    $('sp-play').onclick = () => {
      if (state.playing) pauseSeg();
      else {
        const vid = getVideo(), seg = list()[state.idx];
        if (vid && (vid.currentTime >= seg.end - 0.1 || vid.currentTime < seg.start - 0.2)) playSeg(state.idx);
        else if (vid) { const p = vid.play(); if (p) p.catch(() => {}); state.playing = true; render(); startTicker(); }
      }
    };
    $('sp-autopause').onchange = e => { state.autoPause = e.target.checked; render(); };
    $('sp-speed').onchange = e => { const vid = getVideo(); if (vid) vid.playbackRate = Number(e.target.value); };
    panel.querySelectorAll('.sp-mode').forEach(b => {
      b.onclick = () => {
        const wasPlaying = state.playing;
        const curT = getVideo() ? getVideo().currentTime : list()[state.idx].start;
        state.mode = b.dataset.mode;
        const items = list();
        let best = 0, bestDiff = 1e9;
        items.forEach((s, i) => { const d = Math.abs(s.start - curT); if (d < bestDiff) { bestDiff = d; best = i; } });
        state.idx = best;
        renderList(); render();
        if (wasPlaying) playSeg(best);
      };
    });
    $('sp-list').onclick = e => {
      const item = e.target.closest('.sp-item');
      if (item) playSeg(Number(item.dataset.i));
    };
    $('sp-collapse').onclick = () => {
      const b = $('sp-body');
      b.style.display = b.style.display === 'none' ? 'block' : 'none';
    };
    $('sp-hide').onclick = () => window.__spMainController.toggle(false);

    let drag = null;
    $('sp-header').addEventListener('mousedown', e => {
      if (e.target.tagName === 'BUTTON') return;
      const r = panel.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.preventDefault();
    });
    window.addEventListener('mousemove', e => {
      if (!drag) return;
      panel.style.left = Math.max(0, Math.min(window.innerWidth - 80, e.clientX - drag.dx)) + 'px';
      panel.style.top = Math.max(0, Math.min(window.innerHeight - 40, e.clientY - drag.dy)) + 'px';
      panel.style.right = 'auto'; panel.style.bottom = 'auto';
    });
    window.addEventListener('mouseup', () => { drag = null; });

    if (!window.__spKeysBound) {
      window.__spKeysBound = true;
      window.addEventListener('keydown', e => {
        const p = document.getElementById('bbc-sp-panel');
        if (!p || p.style.display === 'none') return;
        if (e.target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
        if (e.code === 'Space') { e.preventDefault(); e.stopPropagation(); document.getElementById('sp-play').click(); }
        else if (e.code === 'ArrowRight' || e.key === 'n' || e.key === 'N') { e.preventDefault(); e.stopPropagation(); document.getElementById('sp-next').click(); }
        else if (e.code === 'ArrowLeft' || e.key === 'p' || e.key === 'P') { e.preventDefault(); e.stopPropagation(); document.getElementById('sp-prev').click(); }
        else if (e.key === 'r' || e.key === 'R') { e.preventDefault(); e.stopPropagation(); document.getElementById('sp-replay').click(); }
      }, true);
    }

    pauseSeg();
    if (getVideo()) getVideo().currentTime = 0;
    renderList(); render();
  }

  function showLauncher() {
    if (launcher && launcher.isConnected) { launcher.style.display = 'block'; return; }
    launcher = document.createElement('button');
    launcher.id = 'bbc-sp-launcher';
    launcher.textContent = '🎬 逐句播放';
    launcher.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;padding:10px 16px;border-radius:24px;border:none;background:#0f2942;color:#fff;font-size:14px;font-weight:600;box-shadow:0 4px 16px rgba(0,0,0,0.25);cursor:pointer;';
    launcher.onclick = () => openPanel();
    document.body.appendChild(launcher);
  }

  async function openPanel() {
    if (launcher) launcher.style.display = 'none';
    if (!panel || !panel.isConnected) {
      const data = cachedData || await fetchSubtitlesAndParse();
      buildPanel(data);
    }
    panel.style.display = 'block';
  }

  window.__spMainController = {
    toggle(force) {
      if (panel && panel.isConnected) {
        const show = typeof force === 'boolean' ? force : panel.style.display === 'none';
        if (show) { openPanel().catch(e => alert('逐句播放打开失败：' + e.message)); }
        else {
          if (state) { clearInterval(state.timer); const vid = Array.from(cachedData.iframe.contentDocument.querySelectorAll('video')).find(x => x.currentSrc); if (vid) { state.internalPause = true; vid.pause(); } state.playing = false; }
          panel.style.display = 'none';
          showLauncher();
        }
      } else {
        openPanel().catch(e => alert('逐句播放打开失败：' + e.message));
      }
    }
  };

  fetchSubtitlesAndParse()
    .then(() => { if (!panel || !panel.isConnected || panel.style.display === 'none') showLauncher(); })
    .catch(e => console.warn('[逐句播放] 字幕预加载未完成：', e.message));
})();
