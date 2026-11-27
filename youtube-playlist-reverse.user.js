// ==UserScript==
// @name         YouTube 재생목록 역순 재생
// @name:en      YouTube Playlist Reverse Play
// @namespace    https://github.com/Vampact/toolbox
// @version      1.1.0
// @description  재생목록 패널에 역순 재생 토글 버튼을 추가합니다. 켜면 자동 재생과 플레이어의 다음·이전 버튼(Shift+N/P)이 목록의 위쪽 방향으로 동작합니다.
// @description:en  Adds a reverse-play toggle to the YouTube playlist panel. When on, autoplay and the player's next/previous buttons (Shift+N/P) move upward through the list.
// @author       Vampact
// @license      MIT
// @homepageURL  https://github.com/Vampact/toolbox
// @supportURL   https://github.com/Vampact/toolbox/issues
// @updateURL    https://raw.githubusercontent.com/Vampact/toolbox/main/youtube-playlist-reverse.user.js
// @downloadURL  https://raw.githubusercontent.com/Vampact/toolbox/main/youtube-playlist-reverse.user.js
// @match        https://www.youtube.com/*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  // 중복 실행 방지 (재설치·수동 주입 시 리스너가 두 번 붙지 않도록)
  if (window.__ytPlaylistReverseLoaded) return;
  window.__ytPlaylistReverseLoaded = true;

  const STORAGE_PREFIX = 'ytPlaylistReverse:';
  const END_THRESHOLD_SEC = 0.5;
  const TICK_INTERVAL_MS = 1000;
  const FALLBACK_DELAY_MS = 8000;
  const BUTTON_ID = 'ytpr-toggle';
  const STYLE_ID = 'ytpr-style';
  const FLOATING_CLASS = 'ytpr-floating';
  const AD_CLASS = 'ad-showing';
  const PLAYBACK_EVENTS = ['timeupdate', 'play'];
  const PLAYER_STATE_ENDED = 0;
  const ENDED_GUARD_SEC = 1;
  const HOST_SELECTOR =
    'ytd-playlist-panel-renderer#playlist #playlist-action-menu #top-level-buttons-computed';
  const PANEL_SELECTOR = 'ytd-playlist-panel-renderer#playlist';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATH =
    'M16 17.01V10h-2v7.01h-3L15 21l4-3.99h-3zM9 3L5 6.99h3V14h2V6.99h3L9 3z';
  const BUTTON_LABEL = '역순 재생';
  const TITLE_ON = '역순 재생 켜짐 (아래 → 위) · 클릭하면 끕니다';
  const TITLE_OFF = '역순 재생 (아래에서 위로 재생)';

  // 플레이어의 다음·이전 버튼
  const NEXT_CLASS = 'ytp-next-button';
  const PREV_CLASS = 'ytp-prev-button';
  const NAV_SELECTOR = `.${NEXT_CLASS}, .${PREV_CLASS}`;
  const NEXT_KEY_CODE = 'KeyN';
  const PREV_KEY_CODE = 'KeyP';
  // 유튜브의 이전 버튼은 재생이 이만큼 지나면 "현재 영상을 처음부터"로 바뀝니다
  const PREV_RESTART_SEC = 3;
  const NEXT_MARK_ATTR = 'data-ytpr-next-for';
  const ATTR_HREF = 'href';
  const ATTR_PREVIEW = 'data-preview';
  const ATTR_TOOLTIP = 'data-tooltip-text';
  const LIST_END_TEXT = '역순 재생: 마지막 영상입니다';
  const EDITABLE_TAGS = ['INPUT', 'TEXTAREA', 'SELECT'];

  const CSS = `
#${BUTTON_ID} {
  display: inline-flex; align-items: center; justify-content: center;
  flex: none; width: 40px; height: 40px; padding: 0; margin: 0;
  border: none; border-radius: 50%; background: transparent;
  color: var(--yt-spec-text-primary, #0f0f0f); cursor: pointer;
}
#${BUTTON_ID}:hover { background: rgba(128, 128, 128, 0.2); }
#${BUTTON_ID}:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
#${BUTTON_ID}[aria-pressed="true"] {
  color: var(--yt-spec-call-to-action, #065fd4);
  background: rgba(62, 166, 255, 0.18);
}
#${BUTTON_ID} svg { width: 24px; height: 24px; fill: currentColor; pointer-events: none; }
#${BUTTON_ID}.${FLOATING_CLASS} {
  position: fixed; right: 24px; bottom: 24px; z-index: 2200;
  width: 48px; height: 48px; background: #212121; color: #fff;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);
}
#${BUTTON_ID}.${FLOATING_CLASS}[aria-pressed="true"] { background: #065fd4; color: #fff; }
`;

  let buttonEl = null;
  let hostMissingSince = null;
  // 종료 가로채기 가드: 한 번 실행하면 해제되고, 남은 시간이 다시 임계값 이상이 되면 재장전
  let isArmed = true;
  const hookedPlayers = new WeakSet();

  // ---------- 상태 (재생목록 ID 별 localStorage) ----------

  function getListId() {
    if (location.pathname !== '/watch') return null;
    return new URLSearchParams(location.search).get('list');
  }

  // 미니플레이어로 재생 중일 때는 URL 에 재생목록이 없으므로 플레이어에서 읽습니다
  function getPlaybackListId(player) {
    if (location.pathname === '/watch') return getListId();
    if (typeof player.getPlaylistId !== 'function') return null;
    return player.getPlaylistId() || null;
  }

  function isEnabled(listId) {
    try {
      return localStorage.getItem(STORAGE_PREFIX + listId) === '1';
    } catch (err) {
      return false;
    }
  }

  function setEnabled(listId, enabled) {
    try {
      if (enabled) localStorage.setItem(STORAGE_PREFIX + listId, '1');
      else localStorage.removeItem(STORAGE_PREFIX + listId);
      return true;
    } catch (err) {
      return false;
    }
  }

  // ---------- 플레이어 ----------

  function getPlayer() {
    const player = document.getElementById('movie_player');
    if (!player || typeof player.getPlaylist !== 'function') return null;
    return player;
  }

  // 로드 직후에는 getPlaylist() 가 null 이므로 준비 여부를 함께 판정
  function getPlaylist(player) {
    const list = player.getPlaylist();
    return Array.isArray(list) && list.length > 0 ? list : null;
  }

  // 재생목록과 현재 인덱스 (아직 준비되지 않았으면 null)
  function getPosition(player) {
    const playlist = getPlaylist(player);
    if (!playlist) return null;
    const index = player.getPlaylistIndex();
    return index >= 0 && index < playlist.length ? { playlist, index } : null;
  }

  function isLive(player) {
    if (typeof player.getVideoData !== 'function') return false;
    const data = player.getVideoData();
    return Boolean(data && data.isLive);
  }

  // 역순 재생이 켜진 재생목록을 화면에 있는 플레이어로 재생 중일 때만 그 플레이어를 돌려줍니다.
  // (미니플레이어를 닫은 뒤 숨겨진 플레이어에 남은 재생목록에는 반응하지 않도록 표시 여부를 봅니다)
  function getReversingPlayer() {
    const player = getPlayer();
    if (!player || player.getClientRects().length === 0) return null;
    const listId = getPlaybackListId(player);
    return listId && isEnabled(listId) ? player : null;
  }

  function jumpTo(player, index) {
    isArmed = false;
    player.playVideoAt(index);
  }

  // ---------- 토글 버튼 ----------

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  // 유튜브는 Trusted Types 를 강제하므로 innerHTML 대신 DOM API 로 아이콘을 만듭니다
  function createButton() {
    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.setAttribute('aria-label', BUTTON_LABEL);
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICON_PATH);
    svg.appendChild(path);
    button.appendChild(svg);
    button.addEventListener('click', onToggleClick);
    return button;
  }

  function renderButton(listId) {
    if (!buttonEl) return;
    const enabled = isEnabled(listId);
    const pressed = String(enabled);
    const title = enabled ? TITLE_ON : TITLE_OFF;
    if (buttonEl.getAttribute('aria-pressed') !== pressed) {
      buttonEl.setAttribute('aria-pressed', pressed);
    }
    if (buttonEl.title !== title) buttonEl.title = title;
  }

  function findHost() {
    const hosts = Array.from(document.querySelectorAll(HOST_SELECTOR));
    if (hosts.length === 0) return null;
    return hosts.find((host) => host.offsetParent !== null) || hosts[0];
  }

  function removeButton() {
    if (buttonEl) buttonEl.remove();
    buttonEl = null;
    hostMissingSince = null;
  }

  function mountButton(listId) {
    ensureStyle();
    const host = findHost();
    if (host) {
      hostMissingSince = null;
      if (!buttonEl) buttonEl = createButton();
      if (buttonEl.parentElement !== host) {
        buttonEl.classList.remove(FLOATING_CLASS);
        host.appendChild(buttonEl);
      }
    } else {
      // 패널 자리를 못 찾으면(유튜브 DOM 개편 등) 잠시 기다린 뒤 화면 구석 고정 버튼으로 폴백
      if (hostMissingSince === null) hostMissingSince = Date.now();
      if (Date.now() - hostMissingSince < FALLBACK_DELAY_MS) return;
      if (!buttonEl) buttonEl = createButton();
      if (!buttonEl.isConnected) {
        buttonEl.classList.add(FLOATING_CLASS);
        document.body.appendChild(buttonEl);
      }
    }
    renderButton(listId);
  }

  // ---------- 다음 버튼의 미리보기 툴팁 ----------
  // 유튜브는 다음 버튼에 "아래 항목"의 링크·썸네일·제목을 써 두고 마우스를 올릴 때 그 속성을 읽습니다.
  // 역순 모드에서는 실제로 넘어갈 "위 항목"으로 바꿔 써서 툴팁이 이동 대상과 어긋나지 않게 합니다.
  // (이전 버튼은 유튜브가 재생 중에 계속 고쳐 쓰므로 건드리지 않습니다)

  function findPanelTitle(videoId) {
    const link = document.querySelector(`${PANEL_SELECTOR} a#wc-endpoint[href*="v=${videoId}"]`);
    const title = link && link.querySelector('#video-title');
    return title ? title.textContent.trim() : '';
  }

  // 대상 인덱스가 목록 밖이면 링크·썸네일을 비우고 emptyText 만 보여 줍니다
  function describeTarget(listId, playlist, targetIndex, emptyText) {
    if (targetIndex < 0 || targetIndex >= playlist.length) {
      return { [ATTR_HREF]: '', [ATTR_PREVIEW]: '', [ATTR_TOOLTIP]: emptyText };
    }
    const videoId = playlist[targetIndex];
    return {
      [ATTR_HREF]: `https://www.youtube.com/watch?v=${videoId}&list=${listId}`,
      [ATTR_PREVIEW]: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
      [ATTR_TOOLTIP]: findPanelTitle(videoId),
    };
  }

  // 값이 비어 있으면 속성을 지웁니다. 바뀐 속성이 하나라도 있으면 true 를 돌려줍니다
  function applyAttributes(element, values) {
    return Object.keys(values).reduce((changed, name) => {
      const value = values[name] || null;
      if (element.getAttribute(name) === value) return changed;
      if (value === null) element.removeAttribute(name);
      else element.setAttribute(name, value);
      return true;
    }, false);
  }

  // 마우스를 올려 둔 채 영상이 바뀌면 떠 있는 툴팁이 옛 값을 보여 주므로, 속성을 다시 읽게 합니다
  function refreshTooltip(element) {
    if (!element.matches(':hover')) return;
    element.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  }

  // 미니플레이어를 쓰면 플레이어 안에 다음 버튼이 둘(미니플레이어용·기본 컨트롤용) 생기므로 모두 맞춥니다
  function syncNextButtons(player) {
    const position = getPosition(player);
    const listId = getPlaybackListId(player);
    const isReversing = getReversingPlayer() === player;
    player.querySelectorAll(`.${NEXT_CLASS}`).forEach((nextButton) => {
      syncNextButton(nextButton, isReversing, listId, position);
    });
  }

  function syncNextButton(nextButton, isReversing, listId, position) {
    const currentVideoId = position ? position.playlist[position.index] : null;
    const markedFor = nextButton.getAttribute(NEXT_MARK_ATTR);

    if (!isReversing) {
      if (markedFor === null) return;
      nextButton.removeAttribute(NEXT_MARK_ATTR);
      // 같은 영상에서 껐을 때만 유튜브 기본 값(아래 항목)으로 되돌립니다. 영상이 바뀌었으면 유튜브가 새로 써 둡니다
      if (currentVideoId !== markedFor || !listId) return;
      const restored = describeTarget(listId, position.playlist, position.index + 1, '');
      if (applyAttributes(nextButton, restored)) refreshTooltip(nextButton);
      return;
    }
    if (!position) return;
    if (markedFor !== currentVideoId) nextButton.setAttribute(NEXT_MARK_ATTR, currentVideoId);
    const reversed = describeTarget(listId, position.playlist, position.index - 1, LIST_END_TEXT);
    if (applyAttributes(nextButton, reversed)) refreshTooltip(nextButton);
  }

  // 주기 점검: SPA 이동·패널 재렌더링으로 버튼이 사라져도 다시 붙이고, 로드 직후 준비 구간을 기다립니다
  function tick() {
    const player = getPlayer();
    if (player) {
      hookPlayer(player);
      syncNextButtons(player);
    }
    const listId = getListId();
    if (!listId) {
      removeButton();
      return;
    }
    if (!player || !getPlaylist(player)) return;
    mountButton(listId);
  }

  // ---------- 동작: 토글 ----------

  function onToggleClick() {
    const listId = getListId();
    if (!listId) return;
    const next = !isEnabled(listId);
    if (!setEnabled(listId, next)) return;
    renderButton(listId);
    const player = getPlayer();
    if (!player) return;
    syncNextButtons(player);
    if (!next) return;
    // 맨 위 영상에서 켰을 때만 맨 아래로 이동 (중간 영상에서는 이동하지 않음)
    const position = getPosition(player);
    if (position && position.playlist.length > 1 && position.index === 0) {
      player.playVideoAt(position.playlist.length - 1);
    }
  }

  // ---------- 동작: 자동 재생 ----------

  function onPlaybackProgress(event) {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement)) return;
    const player = getReversingPlayer();
    if (!player || !player.contains(video)) return;
    // 광고도 같은 video 요소로 재생되므로 광고 중에는 건너뜁니다
    if (player.classList.contains(AD_CLASS)) return;
    if (isLive(player)) return;

    const remaining = video.duration - video.currentTime;
    if (!Number.isFinite(remaining)) return;
    // 배속 재생에서는 timeupdate 한 번에 지나가는 영상 시간이 늘어나므로 임계값도 배속만큼 넓힙니다
    const threshold = END_THRESHOLD_SEC * Math.max(1, video.playbackRate);
    if (remaining >= threshold) {
      isArmed = true;
      return;
    }

    const position = getPosition(player);
    if (!position) return;
    // 위 항목으로 넘긴 직후에는 이전 영상의 마지막 이벤트가 새 인덱스로 들어올 수 있어 재장전될 때까지 무시합니다
    if (!isArmed) return;

    if (position.index === 0) {
      // 맨 위 영상: 넘기지 않고 멈춥니다.
      // 끝에서 멈춘 뒤 재생을 누르면 유튜브가 곧바로 종료 처리해 아래 항목으로 넘기므로 처음부터 다시 재생합니다
      if (event.type === 'play') player.seekTo(0, true);
      else if (!video.paused) player.pauseVideo();
      return;
    }
    jumpTo(player, position.index - 1);
  }

  // 안전망: 진행 막대를 끝까지 끌거나 End 키를 누르면 timeupdate 를 거치지 않고 바로 종료됩니다.
  // 종료 상태를 감지해 위 항목으로 넘기면 유튜브 기본 이동보다 우선합니다
  function onPlayerStateChange(state) {
    if (state !== PLAYER_STATE_ENDED) return;
    const player = getReversingPlayer();
    if (!player || player.classList.contains(AD_CLASS) || isLive(player)) return;
    // 광고 종료나 이미 넘어간 뒤 늦게 도착한 종료 신호가 아닌지 재생 위치로 한 번 더 확인
    if (player.getDuration() - player.getCurrentTime() >= ENDED_GUARD_SEC) return;
    const position = getPosition(player);
    if (!position || position.index === 0 || !isArmed) return;
    jumpTo(player, position.index - 1);
  }

  function hookPlayer(player) {
    if (hookedPlayers.has(player)) return;
    hookedPlayers.add(player);
    player.addEventListener('onStateChange', onPlayerStateChange);
  }

  // ---------- 동작: 다음·이전 버튼과 Shift+N / Shift+P ----------

  // 역순 모드의 다음/이전을 수행합니다. 재생목록이 준비되지 않아 처리하지 못했으면 false (유튜브 기본 동작에 맡김)
  function navigateReversed(player, isNext) {
    const position = getPosition(player);
    if (!position) return false;
    const { playlist, index } = position;
    if (isNext) {
      // 맨 위에서는 더 넘어갈 영상이 없으므로 아무 것도 하지 않습니다
      if (index > 0) jumpTo(player, index - 1);
      return true;
    }
    // 이전: 유튜브 기본과 같은 규칙을 반대 방향으로 적용합니다.
    // 재생이 조금 진행된 뒤에는 현재 영상을 처음부터, 그 전에는 직전에 본 영상(아래 항목)으로 갑니다
    const isAd = player.classList.contains(AD_CLASS);
    const isLast = index === playlist.length - 1;
    if (isLast || (!isAd && player.getCurrentTime() > PREV_RESTART_SEC)) player.seekTo(0, true);
    else jumpTo(player, index + 1);
    return true;
  }

  function blockDefault(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onNavClick(event) {
    // 새 탭으로 열기(Ctrl·휠 클릭 등)는 링크 기본 동작에 맡깁니다
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    const navButton = event.target instanceof Element ? event.target.closest(NAV_SELECTOR) : null;
    if (!navButton) return;
    const player = getReversingPlayer();
    if (!player || !player.contains(navButton)) return;
    if (navigateReversed(player, navButton.classList.contains(NEXT_CLASS))) blockDefault(event);
  }

  function isTypingTarget(event) {
    const element = event.composedPath()[0];
    if (!(element instanceof Element)) return false;
    return element.isContentEditable || EDITABLE_TAGS.includes(element.tagName);
  }

  function onNavKeydown(event) {
    if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.code !== NEXT_KEY_CODE && event.code !== PREV_KEY_CODE) return;
    if (isTypingTarget(event)) return;
    const player = getReversingPlayer();
    if (!player) return;
    // 키를 누르고 있어 반복 입력되는 동안에는 한 번만 이동합니다
    if (event.repeat) {
      blockDefault(event);
      return;
    }
    if (navigateReversed(player, event.code === NEXT_KEY_CODE)) blockDefault(event);
  }

  // 미디어 이벤트는 버블링되지 않으므로 캡처 단계에서 받습니다 (video 요소가 교체되어도 유지됨)
  PLAYBACK_EVENTS.forEach((type) => document.addEventListener(type, onPlaybackProgress, true));
  // 유튜브의 처리보다 먼저 받아야 기본 이동을 막을 수 있으므로 캡처 단계에서 받습니다
  document.addEventListener('click', onNavClick, true);
  window.addEventListener('keydown', onNavKeydown, true);
  window.addEventListener('yt-navigate-finish', tick);
  setInterval(tick, TICK_INTERVAL_MS);
  tick();
})();
