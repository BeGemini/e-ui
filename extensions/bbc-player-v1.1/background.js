async function injectMain(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['main.js'],
    world: 'MAIN'
  });
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === 'SP_AUTO_INIT' && sender.tab && sender.tab.id) {
    injectMain(sender.tab.id).catch(e => console.warn('自动注入逐句播放失败:', e));
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await injectMain(tab.id);
  } catch (e) {
    console.error('注入逐句播放失败:', e);
  }
});
