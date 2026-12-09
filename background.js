// ツールバーのアイコンをクリック、またはショートカット (Alt+J) で 翻訳 / 元に戻す を切り替える
async function toggle(tab) {
  if (!tab?.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => window.__jaTranslator?.toggle(),
    });
  } catch (e) {
    // chrome:// やウェブストアなど、拡張機能が動けないページ → アイコンに一瞬「×」を出して知らせる
    console.warn('このページでは実行できません:', e);
    chrome.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#cf222e' });
    chrome.action.setBadgeText({ tabId: tab.id, text: '×' });
    setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: '' }), 2000);
  }
}

chrome.action.onClicked.addListener(toggle);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'toggle-translate') toggle(tab);
});
