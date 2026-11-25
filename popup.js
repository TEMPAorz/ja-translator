async function run(action) {
  const msg = document.getElementById('msg');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (a) => window.__jaTranslator?.[a](),
      args: [action],
    });
    window.close();
  } catch (e) {
    msg.textContent = 'このページでは実行できません（chrome:// やストアのページなど）。';
  }
}

document.getElementById('translate').addEventListener('click', () => run('translate'));
document.getElementById('revert').addEventListener('click', () => run('revert'));
