if (!window.__spBridgeLoaded) {
  window.__spBridgeLoaded = true;
  chrome.runtime.sendMessage({ type: 'SP_AUTO_INIT' }).catch(() => {});
}
