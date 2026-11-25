// キーボードショートカット (Alt+J) で翻訳 / 元に戻す を切り替える
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-translate' || !tab?.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.__jaTranslator?.toggle(),
    });
  } catch (e) {
    console.warn('このページでは実行できません:', e);
  }
});
